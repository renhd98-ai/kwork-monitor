/**
 * Чтение публичной ленты Биржи Kwork и фильтр заказов под карточки маркетплейсов.
 * Общий модуль: им пользуются облачный бот (cloud/run.js) и монитор на Маке (scripts/kwork_monitor.js).
 *
 * Читаем только первую страницу рубрик (robots.txt Kwork закрывает пагинацию), между запросами пауза.
 */
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

// Рубрики: c=286 «Маркетплейсы и соцсети» и c=270 «Презентации и инфографика» (Дизайн),
// c=112 «Маркетплейсы и доски объявлений» (Маркетинг), c=15 весь «Дизайн» — с фильтром по словам.
const SOURCES = [
  { c: 286, trusted: true },
  { c: 270, trusted: true },
  { c: 112, trusted: false },
  { c: 15, trusted: false },
];

const KEYWORDS = /инфограф|карточ|слайд|маркетплейс|wildberries|вайлдбер|валдбер|в[ао]?лб[еэ]р|\bwb\b|\bвб\b|ozon|озон|яндекс[ .-]?маркет|рич[- ]?контент|rich|обложк|главн\w* фото/i;
// Для «чужих» рубрик нужен явный признак дизайна карточек, а не, например, заливки товаров.
const CARD_DESIGN = /инфограф|слайд|обложк|главн\w* (фото|изображ|слайд|картин)|рич[- ]?контент|rich[- ]?content|дизайн\w*\s+(\S+\s+){0,2}карточ|карточ\w*\s+(\S+\s+){0,2}(для\s+)?(wb|вб|wildberries|вайлдбер|ozon|озон|маркетплейс)/i;
const DESIGN_WORDS = /инфограф|карточ|слайд|дизайн|обложк|плашк|баннер|фото|изображ|картин/i;

const HARD_REJECT = [
  [/3[dд][ -]?(модел|визуал|рендер)|blender|блендер|cinema ?4d|3ds ?max/i, '3D-моделирование'],
  [/видео|монтаж|ролик|reels|рилс|shorts|анимац/i, 'видео / анимация'],
  [/фотосесс|фотосъ[её]мк|предметн\w* съ[её]мк/i, 'нужна фотосъёмка'],
  [/выкуп|отзыв\w* на|самовыкуп/i, 'выкупы / отзывы'],
  [/логин и пароль|доступ к (личному )?кабинет/i, 'просят доступ к кабинету'],
  [/excel|эксель|таблиц/i, 'таблицы / Excel'],
  [/(дизайн\w*|редизайн\w*|стил\w*)\s+(\S+\s+){0,3}сайт|ui[- ]?kit|интерфейс/i, 'дизайн сайта / интерфейса'],
];

const MIN_PER_SLIDE = 250; // ₽ за слайд: дешевле не берём
const MAX_AGE_DAYS = 7;

class BlockedError extends Error {}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function decodeEntities(s) {
  const map = { mdash: '—', ndash: '–', laquo: '«', raquo: '»', quot: '"', amp: '&', lt: '<', gt: '>', nbsp: ' ', hellip: '…', rsquo: '’', lsquo: '‘' };
  return String(s || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&([a-z]+);/gi, (m, n) => map[n.toLowerCase()] ?? m)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\r\n/g, '\n');
}

// Достаёт window.stateData={...} из HTML и парсит как JSON.
function extractState(html) {
  const start = html.indexOf('window.stateData=');
  if (start < 0) throw new BlockedError('на странице нет данных ленты (проверка защиты QRATOR или Kwork поменял вёрстку)');
  const i = start + 'window.stateData='.length;
  let depth = 0, inStr = false, esc = false, j = i;
  for (; j < html.length; j++) {
    const c = html[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) break;
  }
  return JSON.parse(html.slice(i, j + 1));
}

async function fetchCategory(c) {
  const res = await fetch(`https://kwork.ru/projects?c=${c}`, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ru-RU,ru;q=0.9' },
    signal: AbortSignal.timeout(30e3),
  });
  if (res.status === 401 || res.status === 403 || res.status === 429) throw new BlockedError(`HTTP ${res.status}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const state = extractState(await res.text());
  return (state.wantsListData && state.wantsListData.wants) || [];
}

// Сколько слайдов/карточек просят (берём максимальное упомянутое число).
function requestedCount(text) {
  let max = 0;
  const re = /(\d{1,3})\s*(?:шт\.?\s*)?(?:карточ|слайд|изображен|картин|инфограф|фото|макет)/gi;
  for (const m of text.matchAll(re)) max = Math.max(max, Number(m[1]));
  return max;
}

function evaluate(w, source) {
  const name = decodeEntities(w.name);
  const description = decodeEntities(w.description);
  const text = `${name}\n${description}`;
  const price = Math.round(Number(w.priceLimit) || 0);
  const reasons = [];

  // date_create у Kwork — московское время
  const ageDays = (Date.now() - new Date(String(w.date_create).replace(' ', 'T') + '+03:00')) / 864e5;
  if (ageDays > MAX_AGE_DAYS) reasons.push(`старый (${Math.round(ageDays)} дн.)`);

  if (!source.trusted && !CARD_DESIGN.test(text)) reasons.push('не про дизайн карточек');
  if (source.trusted && !KEYWORDS.test(text) && !DESIGN_WORDS.test(text)) reasons.push('не про карточки');

  for (const [re, why] of HARD_REJECT) if (re.test(text)) reasons.push(why);

  const count = requestedCount(text);
  if (count >= 2 && price / count < MIN_PER_SLIDE) reasons.push(`${count} шт. за ${price} ₽ (${Math.round(price / count)} ₽/шт.)`);

  return {
    ok: reasons.length === 0,
    reasons,
    item: {
      id: w.id,
      name,
      description,
      price,
      maxPrice: Math.round(Number(w.possiblePriceLimit) || price),
      offers: Number(w.kwork_count) || 0,
      created: w.date_create,
      timeLeft: w.timeLeft || null,
      category: Number(w.category_id),
      count,
      buyer: w.user && w.user.username,
      url: `https://kwork.ru/projects/${w.id}/view`,
    },
  };
}

/**
 * Обходит все рубрики. Возвращает подходящие заказы, отсеянные (с причиной) и ошибки.
 * blocked = ни одна рубрика не отдала данные из-за защиты.
 */
async function fetchFeed() {
  const seen = new Set();
  const matches = [];
  const rejected = [];
  const errors = [];
  let blockedCount = 0;

  for (const [n, source] of SOURCES.entries()) {
    if (n > 0) await sleep(2500 + Math.random() * 3000);
    let wants;
    try {
      wants = await fetchCategory(source.c);
    } catch (e) {
      if (e instanceof BlockedError) blockedCount++;
      errors.push(`рубрика ${source.c}: ${e.message}`);
      continue;
    }
    for (const w of wants) {
      if (seen.has(w.id)) continue;
      seen.add(w.id);
      const { ok, reasons, item } = evaluate(w, source);
      (ok ? matches : rejected).push(ok ? item : { ...item, reasons });
    }
  }
  return { matches, rejected, errors, blocked: blockedCount === SOURCES.length };
}

module.exports = { fetchFeed, evaluate, decodeEntities };
