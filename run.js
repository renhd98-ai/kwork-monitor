#!/usr/bin/env node
/**
 * Облачный монитор Биржи Kwork: одна проверка → новые подходящие заказы в Telegram с черновиком отклика.
 * Запускается GitHub Actions каждые 15 минут (.github/workflows/kwork_monitor.yml), Мак не нужен.
 *
 * Переменные окружения:
 *   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID  — куда слать (обязательно)
 *   ANTHROPIC_API_KEY                     — черновики пишет Claude (необязательно, иначе шаблон)
 *   STATE_FILE                            — где хранить просмотренные заказы (по умолчанию state/seen.json)
 *   DRY_RUN=1                             — печатать сообщения, а не отправлять
 */
const fs = require('fs');
const path = require('path');

// локальный запуск: подхватываем cloud/.env, если он есть
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const { fetchFeed } = require('./lib/feed');
const { makeDraft } = require('./lib/draft');
const tg = require('./lib/telegram');

const STATE_FILE = path.resolve(__dirname, process.env.STATE_FILE || 'state/seen.json');
const MAX_PER_RUN = 5;              // не заваливаем телефон, если вдруг пришла пачка
const FIRST_RUN_WINDOW_H = 2;       // при первом запуске шлём только заказы за последние 2 часа
const ALERT_EVERY_H = 6;            // предупреждение о блокировке не чаще раза в 6 часов
const KEEP_DAYS = 30;

function loadState() {
  try {
    return { ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')), firstRun: false };
  } catch {
    return { seen: {}, lastAlertAt: null, firstRun: true };
  }
}

function saveState(state) {
  const { firstRun, ...data } = state;
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2));
}

function createdAt(item) {
  return new Date(String(item.created).replace(' ', 'T') + '+03:00');
}

(async () => {
  const state = loadState();
  const { matches, errors, blocked } = await fetchFeed();
  for (const e of errors) console.error(`✗ ${e}`);

  if (blocked) {
    const since = state.lastAlertAt ? (Date.now() - new Date(state.lastAlertAt)) / 36e5 : Infinity;
    if (since >= ALERT_EVERY_H) {
      await tg.send(`⚠️ <b>Kwork не отдаёт ленту облачному монитору</b>\n${errors.map((e) => e.replace(/[<>&]/g, '')).join('\n')}\n\nПохоже, защита QRATOR блокирует IP GitHub. Монитор на Маке (start_remote.command) продолжит работать.`);
      state.lastAlertAt = new Date().toISOString();
    }
    saveState(state);
    console.error('Лента недоступна: все рубрики заблокированы');
    return;
  }

  let fresh = matches.filter((m) => !state.seen[m.id]);
  if (state.firstRun) {
    // кэш пустой (первый запуск или GitHub его очистил): старые заказы просто запоминаем
    const cutoff = Date.now() - FIRST_RUN_WINDOW_H * 36e5;
    for (const m of fresh) if (createdAt(m) < cutoff) state.seen[m.id] = new Date().toISOString();
    fresh = fresh.filter((m) => !state.seen[m.id]);
    console.log(`Первый запуск: запомнил ${matches.length - fresh.length} старых заказов`);
  }

  fresh.sort((a, b) => createdAt(a) - createdAt(b));
  for (const item of fresh.slice(0, MAX_PER_RUN)) {
    const draft = await makeDraft(item);
    await tg.sendOrder(item, draft);
    state.seen[item.id] = new Date().toISOString();
    console.log(`→ отправлено: ${item.id} ${item.name} (${draft.source})`);
    await new Promise((r) => setTimeout(r, 1200));
  }
  // остаток пачки придёт следующим запуском

  const cutoff = Date.now() - KEEP_DAYS * 864e5;
  for (const [id, at] of Object.entries(state.seen)) if (new Date(at) < cutoff) delete state.seen[id];
  saveState(state);
  console.log(`Готово: подходящих ${matches.length}, новых ${fresh.length}, в памяти ${Object.keys(state.seen).length}`);
})().catch((e) => {
  console.error('✗', e.message);
  process.exit(1);
});
