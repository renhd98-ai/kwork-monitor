/**
 * Отправка сообщений в Telegram через Bot API.
 * Нужны TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID. С DRY_RUN=1 сообщение печатается в консоль, а не отправляется.
 */

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function money(n) {
  return Number(n || 0).toLocaleString('ru-RU').replace(/ /g, ' ');
}

async function send(text, { buttons } = {}) {
  const body = {
    chat_id: process.env.TELEGRAM_CHAT_ID,
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  };
  if (buttons) body.reply_markup = { inline_keyboard: buttons };

  if (process.env.DRY_RUN) {
    console.log('\n----- Telegram (DRY_RUN) -----\n' + text + (buttons ? `\n[кнопка] ${buttons[0][0].text} → ${buttons[0][0].url}` : '') + '\n------------------------------');
    return;
  }
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
    throw new Error('нет TELEGRAM_BOT_TOKEN или TELEGRAM_CHAT_ID');
  }
  const res = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20e3),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`Telegram: ${data.description || res.status}`);
}

function orderMessage(item, draft) {
  const lines = [
    `🔥 <b>Новый заказ: ${esc(item.name)}</b>`,
    `💰 Бюджет: <b>${money(item.price)} ₽</b>${item.maxPrice > item.price ? ` (можно до ${money(item.maxPrice)} ₽)` : ''} | Откликов: <b>${item.offers}</b>${item.timeLeft ? ` | ⏳ ${esc(item.timeLeft)}` : ''}`,
    '',
    `📝 <b>Суть ТЗ:</b> ${esc(draft.summary)}`,
    '',
    `📋 <b>Готовый черновик отклика</b> (нажми на текст, чтобы скопировать):`,
    `<code>${esc(draft.reply)}</code>`,
    '',
    `💵 В форму: <b>${money(draft.price)} ₽</b> · срок <b>${draft.days} дн.</b>${draft.source === 'template' ? '\n<i>Черновик по шаблону, без ИИ: проверь перед отправкой.</i>' : ''}`,
  ];
  let text = lines.join('\n');
  // лимит Telegram — 4096 символов; режем только суть ТЗ, отклик не трогаем
  if (text.length > 4000) text = text.replace(esc(draft.summary), esc(draft.summary.slice(0, 300)) + '…');
  return text;
}

async function sendOrder(item, draft) {
  await send(orderMessage(item, draft), { buttons: [[{ text: 'Открыть заказ в Kwork', url: item.url }]] });
}

module.exports = { send, sendOrder, orderMessage };
