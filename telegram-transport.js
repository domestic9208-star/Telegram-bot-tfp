'use strict';

// Telegram Bot API transport that presents the small Baileys-like surface
// used by the original TFP command engine. This lets the original economy and
// command logic run without connecting to WhatsApp.
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
if (!TOKEN) throw new Error('Не задан TELEGRAM_BOT_TOKEN в Render → Environment.');
const API = `https://api.telegram.org/bot${TOKEN}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let pollStarted = false;
let botInfo = null;
let offset = 0;

async function api(method, body, options = {}) {
  const response = await fetch(`${API}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: options.signal
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) throw new Error(data.description || `Telegram API ${method}: HTTP ${response.status}`);
  return data.result;
}
function jidToChatId(jid) {
  const raw = String(jid || '').split('@')[0].split(':')[0];
  if (!/^-?\d+$/.test(raw)) throw new Error(`Неизвестный Telegram chat id: ${jid}`);
  return Number(raw);
}
function textFromMessage(m) {
  let text = String(m.text || m.caption || '').trim();
  if (text.startsWith('/')) {
    const parts = text.split(/\s+/);
    const command = parts.shift().split('@')[0].slice(1).toLowerCase();
    const aliases = { start: 'меню', help: 'меню', menu: 'меню', ping: 'пинг' };
    text = ':' + (aliases[command] || command) + (parts.length ? ' ' + parts.join(' ') : '');
  }
  return text;
}
function toWaMessage(m) {
  const chatId = String(m.chat.id);
  const isGroup = m.chat.type === 'group' || m.chat.type === 'supergroup';
  const senderId = String(m.from?.id || chatId);
  const jid = isGroup ? `${chatId}@g.us` : `${chatId}@s.whatsapp.net`;
  const raw = textFromMessage(m);
  if (!raw) return null;
  const msg = {
    key: {
      remoteJid: jid,
      id: String(m.message_id),
      fromMe: false,
      ...(isGroup ? { participant: `${senderId}@s.whatsapp.net` } : {})
    },
    messageTimestamp: Number(m.date || Math.floor(Date.now() / 1000)),
    pushName: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') || m.from?.username || 'Игрок',
    message: { conversation: raw }
  };
  if (m.reply_to_message?.from?.id) {
    msg.message = { extendedTextMessage: { text: raw, contextInfo: {
      participant: `${m.reply_to_message.from.id}@s.whatsapp.net`,
      stanzaId: String(m.reply_to_message.message_id)
    } } };
  }
  return msg;
}
async function sendPayload(chatId, content, quoted) {
  const c = content || {};
  const reply_parameters = quoted?.key?.id && /^\d+$/.test(String(quoted.key.id))
    ? { message_id: Number(quoted.key.id), allow_sending_without_reply: true }
    : undefined;
  const common = { chat_id: chatId, ...(reply_parameters ? { reply_parameters } : {}) };
  if (c.delete && quoted?.key?.id) {
    return api('deleteMessage', { chat_id: chatId, message_id: Number(quoted.key.id) });
  }
  if (c.text !== undefined) {
    const text = String(c.text).slice(0, 4096);
    return api('sendMessage', { ...common, text, disable_web_page_preview: true });
  }
  if (c.image || c.photo) {
    const photo = c.image || c.photo;
    if (Buffer.isBuffer(photo)) throw new Error('Отправка локального изображения пока не подключена к Telegram transport.');
    return api('sendPhoto', { ...common, photo: typeof photo === 'string' ? photo : photo.url, caption: String(c.caption || '').slice(0, 1024) });
  }
  if (c.document) {
    const document = c.document;
    if (Buffer.isBuffer(document)) throw new Error('Отправка локальных файлов пока не подключена к Telegram transport.');
    return api('sendDocument', { ...common, document: typeof document === 'string' ? document : document.url, caption: String(c.caption || '').slice(0, 1024) });
  }
  if (c.video) {
    const video = c.video;
    if (Buffer.isBuffer(video)) throw new Error('Отправка локального видео пока не подключена к Telegram transport.');
    return api('sendVideo', { ...common, video: typeof video === 'string' ? video : video.url, caption: String(c.caption || '').slice(0, 1024) });
  }
  return api('sendMessage', { ...common, text: String(c.caption || 'Действие пока не поддерживается в Telegram.') });
}

async function startPolling(sock) {
  if (pollStarted) return;
  pollStarted = true;
  try {
    botInfo = await api('getMe', {});
    sock.user = { id: `${botInfo.id}@s.whatsapp.net`, name: botInfo.username || botInfo.first_name, lid: null };
    try {
      await api('setMyCommands', { commands: [
        { command: 'start', description: 'Открыть меню TFP' },
        { command: 'menu', description: 'Список команд' },
        { command: 'balance', description: 'Баланс игрока' },
        { command: 'profile', description: 'Профиль игрока' },
        { command: 'ping', description: 'Проверить бота' }
      ] });
    } catch (e) { console.warn('Не удалось установить список команд Telegram:', e.message); }
    sock.ev.emit('connection.update', { connection: 'open' });
    console.log(`🤖 Telegram-бот @${botInfo.username} запущен.`);
  } catch (e) {
    console.error('Не удалось подключить Telegram:', e.message);
    throw e;
  }
  while (true) {
    try {
      const updates = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'edited_message'] });
      for (const update of updates || []) {
        offset = Math.max(offset, Number(update.update_id) + 1);
        const incoming = update.message || update.edited_message;
        if (!incoming) continue;
        if (String(incoming.text || '').trim().toLowerCase() === '/myid') {
          await api('sendMessage', { chat_id: incoming.chat.id, text: `Твой Telegram ID: ${incoming.from?.id || 'не определён'}\nДобавь его в Render → Environment как TELEGRAM_OWNER_ID.` });
          continue;
        }
        const msg = toWaMessage(incoming);
        if (!msg) continue;
        sock.ev.emit('messages.upsert', { type: 'notify', messages: [msg] });
      }
    } catch (e) {
      console.error('Ошибка Telegram polling:', e.message);
      await sleep(2500);
    }
  }
}

async function makeWASocket() {
  const ev = new EventEmitter();
  const sock = {
    ev,
    user: { id: '0@s.whatsapp.net', name: 'TFP Telegram' },
    sendMessage: async (jid, content, options = {}) => {
      const chatId = jidToChatId(jid);
      const result = await sendPayload(chatId, content, options.quoted);
      return { key: { id: String(result.message_id), remoteJid: jid, fromMe: true } };
    },
    sendPresenceUpdate: async () => {},
    groupMetadata: async jid => ({ id: jid, subject: `Telegram group ${jid}`, desc: `[bot_tfp_${botInfo?.id || '0'}]`, participants: [] }),
    groupFetchAllParticipating: async () => ({}),
    groupSettingUpdate: async () => ({}),
    groupUpdateDescription: async () => ({}),
    groupUpdateSubject: async () => ({}),
    groupParticipantsUpdate: async () => ({}),
    profilePictureUrl: async () => null,
    updateMediaMessage: async () => ({}),
    requestPairingCode: async () => { throw new Error('Telegram не использует WhatsApp pairing code.'); },
    end: () => {}
  };
  setTimeout(() => startPolling(sock).catch(e => console.error(e)), 20);
  return sock;
}
async function useMultiFileAuthState(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return { state: { creds: { registered: true } }, saveCreds: async () => {} };
}
async function fetchLatestWaWebVersion() { return { version: [2, 3000, 0] }; }
async function downloadMediaMessage() { throw new Error('Загрузка WhatsApp media не поддерживается в Telegram transport.'); }

module.exports = {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason: { restartRequired: 515, loggedOut: 401 },
  fetchLatestWaWebVersion,
  downloadMediaMessage,
  Browsers: { ubuntu: name => ['Telegram', name || 'Bot', '1.0'] }
};
