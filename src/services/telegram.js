import { config } from '../config.js';
import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid, randomString } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { bus } from '../lib/bus.js';
import { getEntitlements } from './entitlements.js';
import { postMessage } from './chat.js';
import { filesAsText } from './files.js';
import { parseStageCommand, markFromChat, stageLabel } from './salesauto.js';
/** A message as text for Telegram: its words plus links to any photos or files. */
const tgBody = (m) => [String(m?.body ?? ''), filesAsText(typeof m?.attachments === 'string' ? fromJson(m.attachments, []) : m?.attachments, config.appUrl)].filter(Boolean).join('\n');

/**
 * Telegram integration (two-way).
 *  - Every visitor message is forwarded to the workspace's Telegram group/chat by the workspace's own bot.
 *  - Replying to a forwarded message in Telegram sends the reply to the visitor's chat widget.
 * Each workspace connects its own bot (token from @BotFather), so tenants never share a bot.
 * Updates arrive by webhook in production (https APP_URL) or by long polling in local development.
 */

const SECRET_KEYS = ['bot_token', 'webhook_secret', 'password_enc'];
export const maskConfig = (cfg) => Object.fromEntries(Object.entries(cfg || {}).map(([k, v]) => [k, SECRET_KEYS.includes(k) && v ? '••••••' : v]));

export async function tg(token, method, body = {}, retried = false) {
  const r = await fetch(`${config.telegram.apiBase}/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
  const moved = j.parameters?.migrate_to_chat_id;
  if (!j.ok && moved && body.chat_id !== undefined && !retried) {
    // The group was upgraded to a supergroup and got a new id: follow it, then retry.
    await migrateChat(String(body.chat_id), String(moved));
    return tg(token, method, { ...body, chat_id: moved }, true);
  }
  if (!j.ok) throw Object.assign(new Error(j.description || 'Telegram request failed'), { telegram: j });
  return j.result;
}

/** Alerts sent while running tests. */
export const alertOutbox = [];
/** A short alert (HTML) to every linked Telegram group of the workspace that covers this website, with an optional button. */
export async function alertGroups(orgId, websiteId, html, button) {
  const list = (await telegramIntegrations({ org_id: orgId, is_active: true })).filter((i) => i.cfg.chat_id && i.cfg.bot_token && (!i.website_id || i.website_id === websiteId));
  for (const i of list) await sendToGroup(i, html, button).catch((e) => console.error('[telegram] alert', e.message));
  return list.length;
}
/** One HTML message (with an optional link button) to a linked Telegram group. */
export async function sendToGroup(i, html, button) {
  const body = { chat_id: i.cfg.chat_id, text: html, parse_mode: 'HTML', disable_web_page_preview: true, ...(button && /^https:/.test(button.url) ? { reply_markup: { inline_keyboard: [[{ text: button.text, url: button.url }]] } } : {}) };
  if (config.isTest) { alertOutbox.push(body); return; }
  await tg(i.cfg.bot_token, 'sendMessage', body);
}

/** A Telegram group became a supergroup (new chat id): update the linked desk and stored message links. */
async function migrateChat(oldId, newId) {
  for (const i of await telegramIntegrations()) {
    if (String(i.cfg.chat_id) !== oldId) continue;
    await saveConfig(i.id, { chat_id: newId, chat_type: 'supergroup' });
    console.log(`[telegram] group ${oldId} was upgraded to supergroup ${newId} — following it`);
  }
  await db('telegram_links').where({ chat_id: oldId }).update({ chat_id: newId });
}

export const usePolling = () => config.telegram.polling === 'true' || (config.telegram.polling === 'auto' && !config.appUrl.startsWith('https://'));

async function telegramIntegrations(where = {}) {
  return (await db('integrations').where({ type: 'telegram', ...where })).map((i) => ({ ...i, cfg: fromJson(i.config, {}) }));
}
/** Merge into the stored config (re-reads first so concurrent updates are not lost). */
async function saveConfig(id, patch) {
  const row = await db('integrations').where({ id }).first();
  if (!row) return null;
  const cfg = { ...fromJson(row.config, {}), ...patch };
  await db('integrations').where({ id }).update({ config: toJson(cfg), updated_at: now() });
  return cfg;
}

export async function connectTelegram(orgId, { bot_token, website_id }, actor) {
  const token = String(bot_token || '').trim();
  if (!/^\d+:[\w-]{20,}$/.test(token)) throw badRequest('That does not look like a Telegram bot token. It looks like 123456789:AA… and comes from @BotFather.');
  let me;
  try { me = await tg(token, 'getMe'); } catch { throw badRequest('Telegram rejected this bot token. Copy it again from @BotFather.'); }
  const taken = (await telegramIntegrations()).find((i) => i.cfg.bot_id === me.id);
  if (taken && taken.org_id !== orgId) throw badRequest('This bot is already connected to another workspace. Create a separate bot for this workspace.');
  if (taken) await db('integrations').where({ id: taken.id }).delete();

  const id = uuid();
  const mode = usePolling() ? 'polling' : 'webhook';
  const cfg = { bot_token: token, bot_id: me.id, bot_username: me.username, connect_code: randomString(8).toUpperCase(), chat_id: null, chat_title: null,
    webhook_secret: randomString(40), mode, update_offset: 0 };
  await db('integrations').insert({ id, org_id: orgId, website_id: website_id || null, type: 'telegram', config: toJson(cfg), is_active: true, created_at: now() });
  if (mode === 'webhook') {
    await tg(token, 'setWebhook', { url: `${config.appUrl}/api/webhooks/telegram/${id}`, secret_token: cfg.webhook_secret, allowed_updates: ['message', 'callback_query'] });
  } else {
    await tg(token, 'deleteWebhook', {}).catch(() => {}); // getUpdates only works without a webhook
  }
  await registerCommands(token);
  await audit({ orgId, actorId: actor.id, action: 'integration.telegram_connected', targetType: 'integration', targetId: id, meta: { bot: me.username } });
  return db('integrations').where({ id }).first();
}

/** Shows the commands in Telegram's "/" menu. */
export const registerCommands = (token) => tg(token, 'setMyCommands', { commands: [
  { command: 'take', description: 'I will handle this chat' },
  { command: 'assign', description: 'Give this chat to @username' },
  { command: 'release', description: 'Unassign this chat' },
  { command: 'chats', description: 'List open chats with their numbers' },
  { command: 'close', description: 'Close this chat' },
  { command: 'interested', description: 'Sales: customer is interested (reply to their message)' },
  { command: 'quote', description: 'Sales: quotation sent, e.g. /quote 120000' },
  { command: 'won', description: 'Sales: advance paid, e.g. /won 95000' },
  { command: 'lost', description: 'Sales: customer lost' },
  { command: 'help', description: 'How to answer visitors' },
] }).catch(() => {});

export async function disconnectTelegram(orgId, id, actor) {
  const row = await db('integrations').where({ id, org_id: orgId, type: 'telegram' }).first();
  if (!row) throw notFound();
  const cfg = fromJson(row.config, {});
  await tg(cfg.bot_token, 'deleteWebhook', {}).catch(() => {});
  await db('integrations').where({ id }).delete();
  await audit({ orgId, actorId: actor.id, action: 'integration.telegram_disconnected', targetType: 'integration', targetId: id });
}

export async function sendTest(orgId, id) {
  const row = await db('integrations').where({ id, org_id: orgId, type: 'telegram' }).first();
  if (!row) throw notFound();
  const cfg = fromJson(row.config, {});
  if (!cfg.chat_id) throw badRequest('Connect a Telegram chat first: send the /connect command shown on this page.');
  await tg(cfg.bot_token, 'sendMessage', { chat_id: cfg.chat_id, text: '✅ Test message from your live chat. Visitor messages will appear here.' });
}

// ------------------------------------------------------------------ outbound: visitor → Telegram

const visitorLabel = (v) => v?.name || v?.email || v?.phone || `Visitor ${String(v?.id || '').slice(0, 4).toUpperCase()}`;
/** Chats that arrive through a messaging app are labelled with the website and the app, e.g. "possystem.lk · 🟢 WhatsApp". */
const CHANNELS = { whatsapp: ['🟢', 'WhatsApp'], messenger: ['🔵', 'Messenger'], instagram: ['📸', 'Instagram'] };
export const siteLabel = (siteName, channel) => { const c = CHANNELS[channel]; return [siteName || '—', c ? `${c[0]} ${c[1]}` : null].filter(Boolean).join(' · '); };

const h = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mention = (m) => (m?.tg_user_id ? `<a href="tg://user?id=${h(m.tg_user_id)}">${h(m.tg_name || m.tg_username || 'agent')}</a>` : h(m?.tg_username ? `@${m.tg_username}` : m?.tg_name || 'agent'));

/** Status line shown on every card, e.g. "🟢 New · 🔵 Unassigned". */
async function statusLine(integration, conv) {
  const a = await assignmentFor(integration.id, conv.id);
  let status;
  if (conv.status === 'closed') status = '✅ Resolved';
  else if (conv.status === 'pending') status = '⏳ Pending';
  else {
    const answered = await db('messages').where({ conversation_id: conv.id }).whereIn('sender_type', ['agent']).first();
    status = answered ? '💬 Open' : '🟢 New';
  }
  let agent = '🔵 Unassigned';
  if (a) agent = `👤 ${mention(a)}`;
  else if (conv.assigned_user_id) agent = `👤 ${h((await db('users').where({ id: conv.assigned_user_id }).select('name').first())?.name || 'Agent')}`;
  return `${status} · ${agent}`;
}

/** Inline buttons under each card. callback_data: "<action>:<chat number>" (Telegram limit 64 bytes). */
/** Sales pipeline buttons under a customer message; ✔️ marks the stage the customer is in now. */
const SALES_BUTTONS = [['interested', '🔥 Interested'], ['quotation', '📄 Quotation'], ['won', '🎉 Won'], ['lost', '❌ Lost']];
const salesRows = (ref, stage) => {
  const b = SALES_BUTTONS.map(([k, l]) => ({ text: k === stage ? `✔️ ${stageLabel(k)}` : l, callback_data: `st:${ref}:${k}` }));
  return [b.slice(0, 2), b.slice(2)];
};
const stageOf = async (conv) => (conv.contact_id ? (await db('contacts').where({ id: conv.contact_id, org_id: conv.org_id }).first('stage'))?.stage : null) || 'new';
function cardKeyboard(ref, conv, stage) {
  const resolved = conv.status === 'closed';
  return { inline_keyboard: [
    [{ text: '💬 Reply', callback_data: `r:${ref}` }, { text: '👤 Assign Agent', callback_data: `as:${ref}` }],
    [resolved ? { text: '♻️ Reopen', callback_data: `ro:${ref}` } : { text: '✅ Resolve', callback_data: `rs:${ref}` }, { text: '⏳ Pending', callback_data: `p:${ref}` }],
    [{ text: '📝 Note', callback_data: `n:${ref}` }, { text: '🕘 History', callback_data: `h:${ref}` }],
    ...salesRows(ref, stage),
  ] };
}
/** Buttons in an agent's private chat with the bot, for the chat they are handling. */
const privateKeyboard = (ref, stage) => ({ inline_keyboard: [
  [{ text: '🔁 Transfer', callback_data: `as:${ref}` }, { text: '✅ Resolve', callback_data: `rs:${ref}` }],
  [{ text: '🕘 History', callback_data: `h:${ref}` }, { text: '↩️ Release', callback_data: `rl:${ref}` }],
  ...salesRows(ref, stage),
] });
const startLink = (cfg, ref) => `https://t.me/${cfg.bot_username}?start=c${ref}`;
const plainBody = (s) => String(s ?? '').replace(/https:\/\/wa\.me\/\S+/g, '[💬 WhatsApp button]').trim();

/** Open (or re-open) a private one-to-one session with the agent handling a chat. Returns false if Telegram will not let the bot message them yet. */
async function openPrivateSession(integration, cfg, member, conv, ref, { intro = '🔒 You are now handling this chat' } = {}) {
  if (!member?.tg_user_id) return false;
  const [visitor, website, msgs] = await Promise.all([
    conv.visitor_id ? db('visitors').where({ id: conv.visitor_id, org_id: conv.org_id }).first() : null,
    db('websites').where({ id: conv.website_id, org_id: conv.org_id }).select('name').first(),
    db('messages as m').leftJoin('users as u', 'u.id', 'm.sender_id').where({ 'm.conversation_id': conv.id, 'm.is_internal_note': false })
      .orderBy('m.created_at', 'desc').limit(8).select('m.*', 'u.name as user_name'),
  ]);
  const who = visitor?.name || visitorLabel(visitor);
  const label = (m) => (m.sender_type === 'visitor' ? `👤 ${who}` : m.sender_type === 'bot' ? '🤖 Assistant' : `🧑‍💼 ${m.sender_name || m.user_name || 'Agent'}`);
  const lines = [`<b>${intro}</b> — chat #${ref}`, '', `<b>Customer:</b> ${h(who)}`, `<b>Website:</b> ${h(siteLabel(website?.name, conv.channel))}`];
  if (visitor?.email) lines.push(`<b>Email:</b> ${h(visitor.email)}`);
  if (visitor?.phone) lines.push(`<b>WhatsApp:</b> ${h(visitor.phone)}`);
  if (msgs.length) lines.push('', '<b>Conversation so far:</b>', ...msgs.reverse().map((m) => `${label(m)}: ${h(plainBody(m.body).slice(0, 300))}`));
  lines.push('', '✍️ <b>Type here to reply.</b> Only you can answer this customer. Use 🔁 Transfer to hand it to a teammate.');
  try {
    const sent = await tg(cfg.bot_token, 'sendMessage', { chat_id: member.tg_user_id, text: lines.join('\n').slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: privateKeyboard(ref, await stageOf(conv)) });
    await db('telegram_links').insert({ id: uuid(), org_id: integration.org_id, integration_id: integration.id, chat_id: String(member.tg_user_id), tg_message_id: sent.message_id, conversation_id: conv.id, ref, kind: 'session', created_at: now() });
    return true;
  } catch { return false; } // the agent has not pressed START in a private chat with the bot yet
}

/** Send one message to the private chat of the agent handling a conversation. */
async function sendPrivate(integration, cfg, tgUserId, conv, ref, text, { kind = 'pmessage', messageId = null, html = false, reply_markup } = {}) {
  try {
    const sent = await tg(cfg.bot_token, 'sendMessage', { chat_id: tgUserId, text: text.slice(0, 4000), disable_web_page_preview: true, ...(html ? { parse_mode: 'HTML' } : {}), ...(reply_markup ? { reply_markup } : {}) });
    await db('telegram_links').insert({ id: uuid(), org_id: integration.org_id, integration_id: integration.id, chat_id: String(tgUserId), tg_message_id: sent.message_id, conversation_id: conv.id, ref, kind, message_id: messageId, created_at: now() });
    return true;
  } catch { return false; }
}

/** Is this chat handled privately by an agent (so updates go to them, not the group)? */
const privateOwner = async (integration, conv) => {
  if (integration.cfg?.chat_type === 'private') return null; // the support desk itself is a private chat
  const a = await assignmentFor(integration.id, conv.id);
  return a?.tg_user_id ? a : null;
};

/** The formatted notification card for one customer message. */
async function buildCard(integration, conv, ref, message, { first = false } = {}) {
  const [visitor, website] = await Promise.all([
    conv.visitor_id ? db('visitors').where({ id: conv.visitor_id, org_id: conv.org_id }).first() : null,
    db('websites').where({ id: conv.website_id, org_id: conv.org_id }).select('name', 'url').first(),
  ]);
  const lines = [
    `<b>${first ? `🆕 NEW ${CHANNELS[conv.channel] ? `${CHANNELS[conv.channel][1].toUpperCase()} ` : ''}CHAT` : `📩 NEW ${CHANNELS[conv.channel] ? `${CHANNELS[conv.channel][1].toUpperCase()} ` : 'CUSTOMER '}MESSAGE`}</b>`,
    '',
    `<b>Website:</b> ${h(siteLabel(website?.name, conv.channel))}`,
    `<b>Customer:</b> ${h(visitor?.name || visitorLabel(visitor))}`,
  ];
  if (visitor?.email) lines.push(`<b>Email:</b> ${h(visitor.email)}`);
  if (visitor?.phone) lines.push(`<b>WhatsApp:</b> <a href="https://wa.me/${h(visitor.phone.replace(/\D/g, ''))}">${h(visitor.phone)}</a>`);
  lines.push(`<b>Message:</b> ${h(tgBody(message).slice(0, 3000))}`);
  if (visitor?.current_url) lines.push(`<b>Page:</b> ${h(visitor.current_url.slice(0, 300))}`);
  lines.push('', `<i>Conversation #${ref}</i>`, await statusLine(integration, conv));
  return { text: lines.join('\n'), reply_markup: cardKeyboard(ref, conv, await stageOf(conv)) };
}

export async function forwardToTelegram(orgId, conversation, message) {
  const list = (await telegramIntegrations({ org_id: orgId, is_active: true }))
    .filter((i) => i.cfg.chat_id && (!i.website_id || i.website_id === conversation.website_id));
  if (!list.length) return;
  const visitorMsgs = Number((await db('messages').where({ conversation_id: conversation.id, sender_type: 'visitor' }).count({ c: '*' }).first()).c);
  const conv = await db('conversations').where({ id: conversation.id }).first();
  const toGroup = await deliverPrivately(list, conv, async (i, owner, ref) => {
    const site = await db('websites').where({ id: conv.website_id }).select('name').first();
    const v = conv.visitor_id ? await db('visitors').where({ id: conv.visitor_id }).first() : null;
    return sendPrivate(i, i.cfg, owner.tg_user_id, conv, ref, `💬 <b>${h(v?.name || visitorLabel(v))}</b> · ${h(siteLabel(site?.name, conv.channel))} · #${ref}\n${h(tgBody(message).slice(0, 3500))}`,
      { html: true, messageId: message.id, reply_markup: privateKeyboard(ref, await stageOf(conv)) });
  });
  await sendToChats(toGroup, orgId, conv, async (i, ref) => buildCard(i, conv, ref, message, { first: visitorMsgs <= 1 }), { kind: 'message', messageId: message.id });
}

/** Chats handled privately go to the agent's private chat; returns the integrations that should still post in the group. */
async function deliverPrivately(list, conv, sendFn) {
  const toGroup = [];
  for (const i of list) {
    const owner = await privateOwner(i, conv);
    if (owner && await sendFn(i, owner, await chatRef(i.id, conv.id))) continue;
    toGroup.push(i); // not handled privately, or the agent's private chat is not reachable → keep the group informed
  }
  return toGroup;
}

/** Stable per-chat number (#1, #2, …) within one Telegram connection, so /take 12 always means the same visitor. */
async function chatRef(integrationId, conversationId) {
  const existing = await db('telegram_links').where({ integration_id: integrationId, conversation_id: conversationId }).whereNotNull('ref').first();
  if (existing) return existing.ref;
  const max = await db('telegram_links').where({ integration_id: integrationId }).max({ m: 'ref' }).first();
  return Number(max?.m || 0) + 1;
}

/** Sends to each linked chat and records the Telegram message ↔ conversation mapping. Retries once on transient errors. */
async function sendToChats(list, orgId, conversation, contentFor, { kind = 'message', messageId = null } = {}) {
  for (const i of list) {
    try {
      const ref = await chatRef(i.id, conversation.id);
      const c = typeof contentFor === 'function' ? await contentFor(i, ref) : { text: contentFor.replace('{ref}', ref), plain: true };
      const body = { chat_id: i.cfg.chat_id, text: c.text.slice(0, 4000), disable_web_page_preview: true, ...(c.plain ? {} : { parse_mode: 'HTML' }), ...(c.reply_markup ? { reply_markup: c.reply_markup } : {}) };
      const sent = await sendWithRetry(i.cfg.bot_token, body);
      await db('telegram_links').insert({ id: uuid(), org_id: orgId, integration_id: i.id, chat_id: String(i.cfg.chat_id), tg_message_id: sent.message_id, conversation_id: conversation.id, ref, kind, message_id: messageId, created_at: now() });
    } catch (e) { console.error('[telegram] forward failed:', e.message); }
  }
}

async function sendWithRetry(token, body, attempts = 3) {
  for (let n = 1; ; n++) {
    try { return await tg(token, 'sendMessage', body); } catch (e) {
      const wait = e.telegram?.parameters?.retry_after ? e.telegram.parameters.retry_after * 1000 : 1000 * n;
      if (n >= attempts || (e.telegram && e.telegram.error_code && e.telegram.error_code < 429 && e.telegram.error_code !== 409)) throw e; // don't retry bad requests
      await new Promise((r) => setTimeout(r, Math.min(wait, 10000)));
    }
  }
}

/** Show the AI assistant's answers and replies typed in the dashboard, so the Telegram group sees the whole conversation. */
export async function echoToTelegram(orgId, conversation, message) {
  const list = (await telegramIntegrations({ org_id: orgId, is_active: true }))
    .filter((i) => i.cfg.chat_id && (!i.website_id || i.website_id === conversation.website_id));
  if (!list.length) return;
  let who = '🤖 Assistant';
  if (message.sender_type === 'agent') who = `👤 ${(await db('users').where({ id: message.sender_id }).select('name').first())?.name || 'Agent'} (dashboard)`;
  // WhatsApp links are shown as a tappable button instead of a long URL.
  const wa = String(message.body || '').match(/https:\/\/wa\.me\/\S+/g) || [];
  const text = String(message.body || '').replace(/https:\/\/wa\.me\/\S+/g, '').trim();
  const reply_markup = wa.length ? { inline_keyboard: wa.map((url) => [{ text: '💬 WhatsApp', url }]) } : undefined;
  const toGroup = await deliverPrivately(list, conversation, (i, owner, ref) => sendPrivate(i, i.cfg, owner.tg_user_id, conversation, ref, `${who} → #${ref}:\n${text}`, { kind: 'echo', reply_markup }));
  await sendToChats(toGroup, orgId, conversation, async (_i, ref) => ({ text: `${who} → #${ref}:\n${text}`, plain: true, reply_markup }), { kind: 'echo' });
}

/** Keeps Telegram output in the same order as the chat (visitor message before the assistant's answer). */
const chains = new Map();
function inOrder(key, fn) {
  const prev = chains.get(key) || Promise.resolve();
  const next = prev.then(fn, fn).catch((e) => console.error('[telegram]', e.message));
  chains.set(key, next);
  next.finally(() => { if (chains.get(key) === next) chains.delete(key); });
  return next;
}
export const telegramIdle = () => Promise.all([...chains.values()]);

// ------------------------------------------------------------------ inbound: Telegram → visitor

const HELP = 'How to answer website chats:\n'
  + '• Press 💬 Reply on a customer card — the chat moves to your private chat with this bot, and only you can answer it.\n'
  + '• In your private chat just type to reply. 🔁 Transfer gives it to a teammate, ↩️ Release puts it back here, ✅ Resolve closes it.\n'
  + '• 🕘 History on a card shows the conversation to anyone in the group.\n'
  + '• Everyone: open this bot in a private chat once and press START, so chats can be sent to you.\n'
  + '• /chats — open chats with their numbers · /take 12 · /assign 12 @username · /close 12\n'
  + '• Sales pipeline: reply to a customer\'s message with /interested, /quote 120000, /won 95000 or /lost (or /won #12 95000 with the chat number), or tap the buttons under the message\n'
  + '• Start a message with // to talk to your team only.';
/** /won 95000 etc. from Telegram: move the customer in the Sales pipeline and confirm. */
async function stageFromTelegram(cfg, chatId, msg, conv, sc) {
  const r = await markFromChat(conv, { id: null, name: `${memberName(msg.from)} (Telegram)` }, { stage: sc.stage, ...(sc.amount !== null ? { deal_value: sc.amount } : {}) });
  const c = await db('contacts').where({ id: r.contact_id }).first();
  const v = conv.visitor_id ? await db('visitors').where({ id: conv.visitor_id }).first() : null;
  const name = c?.name || c?.phone || visitorLabel(v);
  return say(cfg, chatId, `✅ ${name} → ${stageLabel(r.stage)}${r.deal_value ? ` · Rs ${Number(r.deal_value).toLocaleString('en-US')}` : ''} (Sales pipeline updated)`, msg.message_id);
}
const say = (cfg, chatId, text, replyTo) => tg(cfg.bot_token, 'sendMessage', { chat_id: chatId, text, ...(replyTo ? { reply_to_message_id: replyTo } : {}) }).catch((e) => console.error('[telegram]', e.message));
const memberName = (from) => [from?.first_name, from?.last_name].filter(Boolean).join(' ') || from?.username || 'Someone';
const assigneeLabel = (a) => (a?.tg_username ? `@${a.tg_username}` : a?.tg_name || 'someone');
const isMine = (a, from) => !!a && ((a.tg_user_id && a.tg_user_id === String(from?.id)) || (a.tg_username && from?.username && a.tg_username.toLowerCase() === from.username.toLowerCase()));

export async function assignmentFor(integrationId, conversationId) {
  return db('telegram_assignments').where({ integration_id: integrationId, conversation_id: conversationId }).first();
}
async function setAssignment(integration, conversationId, { tg_user_id = null, tg_username = null, tg_name = null }) {
  await db('telegram_assignments').where({ integration_id: integration.id, conversation_id: conversationId }).delete();
  await db('telegram_assignments').insert({ id: uuid(), org_id: integration.org_id, integration_id: integration.id, conversation_id: conversationId, tg_user_id, tg_username, tg_name, created_at: now() });
}

/** Open chats forwarded to this Telegram chat in the last 24 hours, most recently active first (numbering used by /chats, /take N…). */
async function recentChats(integration, chatId) {
  const since = new Date(Date.now() - 86400000).toISOString();
  const ids = (await db('telegram_links').where({ integration_id: integration.id, chat_id: chatId }).where('created_at', '>=', since).distinct('conversation_id')).map((r) => r.conversation_id);
  if (!ids.length) return [];
  return db('conversations as c').leftJoin('visitors as v', 'v.id', 'c.visitor_id').leftJoin('websites as w', 'w.id', 'c.website_id')
    .whereIn('c.id', ids).where('c.org_id', integration.org_id).whereNot('c.status', 'closed')
    .orderBy('c.last_message_at', 'desc').select('c.*', 'v.name as v_name', 'v.email as v_email', 'v.id as v_id', 'w.name as website_name');
}
const convLabel = (c) => visitorLabel({ id: c.v_id || c.visitor_id, name: c.v_name, email: c.v_email });

export async function handleUpdate(integration, update) {
  const msg = update?.message;
  if (!msg?.chat) return;
  const cfg = fromJson(integration.config, {});
  const chatId = String(msg.chat.id);
  const text = String(msg.text || '').trim();
  const from = msg.from || {};

  // Group upgraded to a supergroup: Telegram tells us the new id in a service message.
  if (msg.migrate_to_chat_id && chatId === String(cfg.chat_id)) return migrateChat(chatId, String(msg.migrate_to_chat_id));
  if (msg.migrate_from_chat_id && String(msg.migrate_from_chat_id) === String(cfg.chat_id)) return migrateChat(String(msg.migrate_from_chat_id), chatId);

  // An agent's private chat with the bot (one-to-one handling of the chats they took).
  if (msg.chat.type === 'private' && cfg.chat_id && chatId !== String(cfg.chat_id) && !/^\/connect\b/i.test(text)) return handlePrivate(integration, cfg, msg);

  const connect = text.match(/^\/(connect|start)(?:@\w+)?(?:\s+(\S+))?/i);
  if (connect && !connect[2] && String(cfg.chat_id || '') !== chatId) {
    // "/connect" without the code (e.g. tapping the command link) — explain instead of staying silent. Never reveal the code here.
    return say(cfg, chatId, '👋 To link this chat, send the full command including the code, for example:\n/connect ABCD1234\n\nYou can find your code in the dashboard: Integrations → Telegram.');
  }
  if (connect && connect[2]) {
    if (connect[2].toUpperCase() !== cfg.connect_code) return say(cfg, chatId, '❌ That code is not valid. Copy the command from Dashboard → Integrations → Telegram.');
    const title = msg.chat.title || [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(' ') || 'this chat';
    // In groups, Telegram's "Group Privacy" hides normal messages from bots — detect it and explain the fix.
    const isGroup = msg.chat.type !== 'private';
    const me = isGroup ? await tg(cfg.bot_token, 'getMe').catch(() => null) : null;
    const privacyOn = !!(isGroup && me && me.can_read_all_group_messages === false);
    await saveConfig(integration.id, { chat_id: chatId, chat_title: title, chat_type: msg.chat.type, privacy_on: privacyOn });
    await audit({ orgId: integration.org_id, actorType: 'system', action: 'integration.telegram_chat_linked', targetType: 'integration', targetId: integration.id, meta: { chat: title } });
    if (privacyOn) {
      return say(cfg, chatId, `✅ Connected! Website messages will appear here.\n\n⚠️ One more step so you can answer by just typing: Telegram "Group Privacy" is ON for this bot, so it cannot see normal messages in this group.\n1. Open @BotFather → /mybots → @${me.username} → Bot Settings → Group Privacy → Turn off\n2. Remove the bot from this group and add it again (or make it a group admin)\n3. Send the /connect command again.\n\nUntil then, use Reply on a visitor's message to answer.`);
    }
    return say(cfg, chatId, `✅ Connected! New website chat messages will appear here.\n\n${HELP}`);
  }
  if (cfg.chat_id !== chatId) return; // ignore chats that were not linked with the code
  if (text.startsWith('//')) return; // private team note — never sent to visitors

  // Learn the Telegram user id of members assigned by @username, so routing works even if they change name.
  if (from.username) {
    await db('telegram_assignments').where({ integration_id: integration.id }).whereNull('tg_user_id').whereRaw('lower(tg_username) = ?', [from.username.toLowerCase()])
      .update({ tg_user_id: String(from.id), tg_name: memberName(from) });
  }

  const command = text.match(/^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  const name = command ? command[1].toLowerCase() : null;
  let arg = command ? String(command[2] || '').trim() : '';
  if (name === 'help') return say(cfg, chatId, HELP);
  const sc = command ? parseStageCommand(text) : null;
  if (sc) {
    // Which customer: the message replied to, else the chat number (#12). Never guessed, so the wrong customer is not marked.
    let target = null;
    if (msg.reply_to_message) {
      const link = await db('telegram_links').where({ integration_id: integration.id, chat_id: chatId, tg_message_id: msg.reply_to_message.message_id }).first();
      if (link) target = await db('conversations').where({ id: link.conversation_id, org_id: integration.org_id }).first();
    } else if (sc.ref) {
      const byRef = await db('telegram_links').where({ integration_id: integration.id, chat_id: chatId, ref: sc.ref }).first();
      if (byRef) target = await db('conversations').where({ id: byRef.conversation_id, org_id: integration.org_id }).first();
    }
    if (!target) return say(cfg, chatId, `Which customer? Reply to their message with ${text.split(/\s/)[0]}${sc.amount ? ` ${sc.amount}` : ''}, or add the chat number: /won #12 95000 (see /chats).`, msg.message_id);
    return stageFromTelegram(cfg, chatId, msg, target, sc);
  }
  if (command && !['take', 'assign', 'release', 'unassign', 'close', 'chats'].includes(name)) return; // other bots' commands

  if (name === 'chats') {
    const list = await recentChats(integration, chatId);
    if (!list.length) return say(cfg, chatId, 'No open website chats in the last 24 hours.');
    const lines = [];
    for (const c of list) lines.push(`#${await chatRef(integration.id, c.id)} ${convLabel(c)} · ${siteLabel(c.website_name, c.channel)} — ${c.subject ? `"${String(c.subject).slice(0, 40)}"` : ''} ${(a => (a ? `👤 ${assigneeLabel(a)}` : '🟢 unassigned'))(await assignmentFor(integration.id, c.id))}`);
    return say(cfg, chatId, `Open chats:\n${lines.join('\n')}\n\nUse /take 12 or /assign 12 @username (with the chat number).`);
  }

  // ---- which conversation does this message/command refer to?
  let conv = null; let implicit = false; let noteMode = false; let focus = null;
  const numbered = arg.match(/^#?(\d{1,6})\b\s*/);
  if (msg.reply_to_message) {
    const link = await db('telegram_links').where({ integration_id: integration.id, chat_id: chatId, tg_message_id: msg.reply_to_message.message_id }).first();
    if (!link) return; // reply to something other than a forwarded chat message
    noteMode = link.kind === 'note_prompt';
    conv = await db('conversations').where({ id: link.conversation_id, org_id: integration.org_id }).first();
    if (conv && !command) await setFocus(integration, from, conv.id, 'reply'); // keep typing to this customer
  } else if (!command && (focus = await focusFor(integration, from))) {
    // The member pressed Reply / Note / Take on a card: plain messages go to that chat.
    conv = focus.conv;
    noteMode = focus.kind === 'note';
    if (noteMode) await setFocus(integration, from, conv.id, 'reply'); // a note is one message; then typing goes to the customer again
  } else if (command && numbered) {
    const byRef = await db('telegram_links').where({ integration_id: integration.id, chat_id: chatId, ref: Number(numbered[1]) }).first();
    conv = byRef ? await db('conversations').where({ id: byRef.conversation_id, org_id: integration.org_id }).first() : null;
    if (!conv) return say(cfg, chatId, `There is no chat #${numbered[1]}. Send /chats to see the list.`, msg.message_id);
    arg = arg.slice(numbered[0].length).trim();
  } else {
    implicit = true;
    if (!command) {
      // Plain message: the chat this member is handling, else the most recent chat.
      const mine = await db('telegram_assignments as a').join('conversations as c', 'c.id', 'a.conversation_id')
        .where({ 'a.integration_id': integration.id }).whereNot('c.status', 'closed')
        .where((q) => { q.where('a.tg_user_id', String(from.id)); if (from.username) q.orWhereRaw('lower(a.tg_username) = ?', [from.username.toLowerCase()]); })
        .orderBy('c.last_message_at', 'desc').select('c.*').first();
      if (mine) conv = mine;
    }
    if (!conv) {
      const link = await db('telegram_links').where({ integration_id: integration.id, chat_id: chatId }).where('created_at', '>=', new Date(Date.now() - 86400000).toISOString())
        .orderBy('created_at', 'desc').orderBy('tg_message_id', 'desc').first();
      if (link) conv = await db('conversations').where({ id: link.conversation_id, org_id: integration.org_id }).first();
    }
    if (!conv) return say(cfg, chatId, 'There is no recent visitor chat. New website messages will appear here.');
  }
  if (!conv) return say(cfg, chatId, 'That conversation no longer exists.', msg.message_id);
  const v = conv.visitor_id ? await db('visitors').where({ id: conv.visitor_id }).first() : null;
  const who = visitorLabel(v);
  const current = await assignmentFor(integration.id, conv.id);

  // ---- assignment commands
  if (name === 'take') {
    if (current && !isMine(current, from)) return say(cfg, chatId, `🔒 ${who} is being handled by ${assigneeLabel(current)}. Ask them to transfer it to you.`, msg.message_id);
    const ref = await chatRef(integration.id, conv.id);
    const inPrivate = await claimChat(integration, cfg, from, conv, ref, { announce: false });
    return say(cfg, chatId, `🙋 ${memberName(from)} is now handling ${who} (#${ref})${inPrivate ? ' in a private chat with the bot' : ''}.`, msg.message_id);
  }
  if (name === 'assign') {
    const mention = (msg.entities || []).find((e) => e.type === 'text_mention' && e.user); // member without @username, picked from Telegram's mention list
    const username = (arg.match(/@(\w{3,})/) || [])[1];
    if (!mention && !username) return say(cfg, chatId, 'Who should handle it? Use /assign @username (or /take to handle it yourself).', msg.message_id);
    const target = mention ? { tg_user_id: String(mention.user.id), tg_username: mention.user.username || null, tg_name: memberName(mention.user) } : { tg_username: username, tg_name: `@${username}` };
    if (!target.tg_user_id && target.tg_username) { // known member by @username → use their id so the chat can go to their private chat
      const known = await db('telegram_members').where({ integration_id: integration.id }).whereRaw('lower(tg_username) = ?', [target.tg_username.toLowerCase()]).first();
      if (known) Object.assign(target, { tg_user_id: known.tg_user_id, tg_name: known.tg_name });
    }
    await setAssignment(integration, conv.id, target);
    const ref = await chatRef(integration.id, conv.id);
    const dm = await openPrivateSession(integration, cfg, target, conv, ref, { intro: `👉 ${memberName(from)} assigned this chat to you` });
    return say(cfg, chatId, `👉 ${who} (#${ref}) is assigned to ${target.tg_username ? `@${target.tg_username}` : target.tg_name}.${dm ? ' It continues in their private chat with the bot.' : ` They should open ${startLink(cfg, ref)} to answer it privately.`}`, msg.message_id);
  }
  if (name === 'release' || name === 'unassign') {
    await db('telegram_assignments').where({ integration_id: integration.id, conversation_id: conv.id }).delete();
    return say(cfg, chatId, `🔓 ${who} is unassigned. Anyone can answer.`, msg.message_id);
  }
  if (name === 'close') {
    await db('conversations').where({ id: conv.id }).update({ status: 'closed', closed_at: now(), updated_at: now() });
    await db('telegram_assignments').where({ integration_id: integration.id, conversation_id: conv.id }).delete();
    bus.emit('conversation.updated', { orgId: conv.org_id, conversation: await db('conversations').where({ id: conv.id }).first() });
    return say(cfg, chatId, `✔️ Chat with ${who} closed.`, msg.message_id);
  }

  // ---- an answer to the "Note" button → internal note (never sent to the customer)
  if (noteMode && !command) {
    if (!text) return;
    await postMessage(conv, { sender_type: 'agent', sender_id: null, body: `📝 ${memberName(from)} (Telegram): ${text.slice(0, 5000)}`, is_internal_note: true, via: 'telegram' });
    return tg(cfg.bot_token, 'setMessageReaction', { chat_id: chatId, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: '✍' }] }).catch(() => {});
  }
  // ---- a normal message → the visitor
  if (!text) return say(cfg, chatId, 'Only text replies can be sent to website visitors.', msg.message_id);
  if (current && !isMine(current, from)) {
    // Someone else is handling this chat: only they can answer it, until they transfer or release it.
    return say(cfg, chatId, `🔒 ${who} is being handled by ${assigneeLabel(current)} — your message was NOT sent.\nAsk them to transfer the chat to you (🔁 Transfer), or tap 🕘 History to read it.`, msg.message_id);
  }
  if (!current && cfg.chat_type !== 'private') {
    // First agent to answer owns the chat; it continues in their private chat with the bot.
    await claimChat(integration, cfg, from, conv, await chatRef(integration.id, conv.id), { announce: true });
  }
  if ((await getEntitlements(conv.org_id)).restricted) return say(cfg, chatId, '⚠️ This workspace is restricted. Update billing to continue replying.', msg.message_id);
  if (conv.status !== 'open') await db('conversations').where({ id: conv.id }).update({ status: 'open', updated_at: now() });
  await postMessage({ ...conv, status: 'open' }, { sender_type: 'agent', sender_id: null, sender_name: memberName(from), body: text.slice(0, 5000), via: 'telegram' });
  await tg(cfg.bot_token, 'setMessageReaction', { chat_id: chatId, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: '👍' }] }).catch(() => {});
  if (implicit) {
    // Typed without picking a chat while several customers are open: say who got it, so nobody answers the wrong person.
    const open = await recentChats(integration, chatId);
    if (open.length > 1) await say(cfg, chatId, `↪️ Sent to ${who} (#${await chatRef(integration.id, conv.id)}). To answer someone else, press 💬 Reply on their card.`, msg.message_id);
  }
}

// ---- focus: the chat a member picked with Reply / Note / Take (valid 30 minutes, renewed by each message)
const FOCUS_MS = 30 * 60000;
async function setFocus(integration, from, conversationId, kind = 'reply') {
  if (!from?.id) return;
  await recordMember(integration, from);
  await db('telegram_members').where({ integration_id: integration.id, tg_user_id: String(from.id) })
    .update({ focus_conversation_id: conversationId, focus_kind: conversationId ? kind : null, focus_at: conversationId ? now() : null });
}
async function focusFor(integration, from) {
  const m = await db('telegram_members').where({ integration_id: integration.id, tg_user_id: String(from?.id) }).first();
  if (!m?.focus_conversation_id || !m.focus_at || Date.now() - Date.parse(m.focus_at) > FOCUS_MS) return null;
  const conv = await db('conversations').where({ id: m.focus_conversation_id, org_id: integration.org_id }).first();
  if (!conv || (conv.status === 'closed' && m.focus_kind !== 'note')) return null;
  await db('telegram_members').where({ id: m.id }).update({ focus_at: now() });
  return { conv, kind: m.focus_kind };
}

// ------------------------------------------------------------------ private one-to-one handling

/** An agent takes a chat: they own it, and it continues in their private chat with the bot. Returns true if the private chat was reached. */
async function claimChat(integration, cfg, from, conv, ref, { announce = true } = {}) {
  const me = { tg_user_id: String(from.id), tg_username: from.username || null, tg_name: memberName(from) };
  await setAssignment(integration, conv.id, me);
  await setFocus(integration, from, conv.id, 'reply');
  const inPrivate = cfg.chat_type === 'private' ? false : await openPrivateSession(integration, cfg, me, conv, ref);
  await redrawGroupCard(integration, cfg, conv.id);
  if (announce) {
    const v = conv.visitor_id ? await db('visitors').where({ id: conv.visitor_id }).first() : null;
    await tg(cfg.bot_token, 'sendMessage', { chat_id: cfg.chat_id, parse_mode: 'HTML', text: `🔒 ${mention(me)} is now handling chat #${ref} (${h(visitorLabel(v))})${inPrivate ? ' in a private chat' : ''}. Tap 🕘 History on the card to read the conversation.` })
      .catch((e) => console.error('[telegram]', e.message));
  }
  return inPrivate;
}

/** Give a chat back to the group: nobody owns it, anyone can press Reply. */
async function releaseChat(integration, cfg, conv, ref, byName) {
  await db('telegram_assignments').where({ integration_id: integration.id, conversation_id: conv.id }).delete();
  await db('telegram_members').where({ integration_id: integration.id, focus_conversation_id: conv.id }).update({ focus_conversation_id: null, focus_kind: null, focus_at: null });
  await redrawGroupCard(integration, cfg, conv.id);
  const v = conv.visitor_id ? await db('visitors').where({ id: conv.visitor_id }).first() : null;
  await tg(cfg.bot_token, 'sendMessage', { chat_id: cfg.chat_id, text: `🔓 ${byName} released chat #${ref} (${visitorLabel(v)}). Anyone can press 💬 Reply to take it.`,
    reply_markup: { inline_keyboard: [[{ text: '💬 Reply', callback_data: `r:${ref}` }, { text: '🕘 History', callback_data: `h:${ref}` }]] } })
    .then((sent) => db('telegram_links').insert({ id: uuid(), org_id: integration.org_id, integration_id: integration.id, chat_id: String(cfg.chat_id), tg_message_id: sent.message_id, conversation_id: conv.id, ref, kind: 'notice', created_at: now() }))
    .catch((e) => console.error('[telegram]', e.message));
}

/** Open chats this member is handling, most recently active first. */
async function myChats(integration, from) {
  return db('telegram_assignments as a').join('conversations as c', 'c.id', 'a.conversation_id')
    .where({ 'a.integration_id': integration.id }).whereNot('c.status', 'closed')
    .where((q) => { q.where('a.tg_user_id', String(from.id)); if (from.username) q.orWhereRaw('lower(a.tg_username) = ?', [from.username.toLowerCase()]); })
    .orderBy('c.last_message_at', 'desc').select('c.*');
}

const PRIVATE_HELP = 'This is your private support chat.\n'
  + '• Press 💬 Reply on a customer card in the team group — the chat moves here and only you can answer it.\n'
  + '• Just type to reply to the customer you are handling.\n'
  + '• Buttons: 🔁 Transfer (give it to a teammate), ✅ Resolve, ↩️ Release (back to the group), 🕘 History.\n'
  + '• /chats — your open chats (tap one to switch).\n'
  + '• Sales pipeline: /interested, /quote 120000, /won 95000, /lost (for the customer you are handling).';

async function handlePrivate(integration, cfg, msg) {
  const from = msg.from || {};
  const chatId = String(msg.chat.id);
  const text = String(msg.text || '').trim();
  const start = text.match(/^\/start(?:@\w+)?(?:\s+c(\d{1,6}))?\s*$/i);
  const isMember = !!(await db('telegram_members').where({ integration_id: integration.id, tg_user_id: String(from.id) }).first());
  if (!isMember && !start?.[1]) return say(cfg, chatId, '👋 This bot is used by our support team. Join the team group to answer website chats.');
  const convByRef = async (ref) => {
    const link = await db('telegram_links').where({ integration_id: integration.id, ref: Number(ref) }).first();
    return link ? db('conversations').where({ id: link.conversation_id, org_id: integration.org_id }).first() : null;
  };

  if (start) {
    if (!start[1]) return say(cfg, chatId, PRIVATE_HELP);
    const conv = await convByRef(start[1]);
    if (!conv) return say(cfg, chatId, `There is no chat #${start[1]}.`);
    const a = await assignmentFor(integration.id, conv.id);
    if (!isMine(a, from)) return say(cfg, chatId, a ? `🔒 Chat #${start[1]} is handled by ${assigneeLabel(a)}.` : `Chat #${start[1]} is not assigned to you. Press 💬 Reply on its card in the group to take it.`);
    await setFocus(integration, from, conv.id, 'reply');
    const recent = await db('telegram_links').where({ integration_id: integration.id, chat_id: chatId, conversation_id: conv.id, kind: 'session' })
      .where('created_at', '>=', new Date(Date.now() - 120000).toISOString()).first();
    if (recent) return say(cfg, chatId, `✅ You are in chat #${start[1]} — just type to reply.`);
    if (!await openPrivateSession(integration, cfg, { tg_user_id: String(from.id) }, conv, Number(start[1]))) return say(cfg, chatId, 'Could not open the chat. Please try again.');
    return;
  }

  const command = text.match(/^\/([a-z_]+)(?:@\w+)?\s*$/i);
  const name = command ? command[1].toLowerCase() : null;
  if (name === 'help') return say(cfg, chatId, PRIVATE_HELP);
  if (name === 'chats') {
    const list = await myChats(integration, from);
    if (!list.length) return say(cfg, chatId, 'You are not handling any chats. Press 💬 Reply on a customer card in the team group.');
    const rows = [];
    for (const c of list.slice(0, 20)) {
      const v = c.visitor_id ? await db('visitors').where({ id: c.visitor_id }).first() : null;
      const ref = await chatRef(integration.id, c.id);
      rows.push([{ text: `#${ref} ${visitorLabel(v)}`.slice(0, 60), callback_data: `sw:${ref}` }]);
    }
    return tg(cfg.bot_token, 'sendMessage', { chat_id: chatId, text: 'Your open chats — tap one to switch to it:', reply_markup: { inline_keyboard: rows } }).catch(() => {});
  }

  // Which chat? The message they replied to, else the chat they are focused on, else their latest chat.
  let conv = null;
  if (msg.reply_to_message) {
    const link = await db('telegram_links').where({ integration_id: integration.id, chat_id: chatId, tg_message_id: msg.reply_to_message.message_id }).first();
    if (link) conv = await db('conversations').where({ id: link.conversation_id, org_id: integration.org_id }).first();
  }
  const asked = parseStageCommand(text)?.ref; // /won #12 95000
  if (asked) {
    const byRef = await db('telegram_links').where({ integration_id: integration.id, ref: asked }).first();
    conv = byRef ? await db('conversations').where({ id: byRef.conversation_id, org_id: integration.org_id }).first() : null;
    if (!conv) return say(cfg, chatId, `There is no chat #${asked}. Send /chats to see the list.`, msg.message_id);
  }
  if (!conv) conv = (await focusFor(integration, from))?.conv || null;
  if (!conv) conv = (await myChats(integration, from))[0] || null;
  if (!conv) return say(cfg, chatId, 'You are not handling any chat right now. Press 💬 Reply on a customer card in the team group.');
  const ref = await chatRef(integration.id, conv.id);
  const a = await assignmentFor(integration.id, conv.id);
  if (!isMine(a, from)) return say(cfg, chatId, `🔒 Chat #${ref} is ${a ? `now handled by ${assigneeLabel(a)}` : 'no longer assigned to you'} — your message was NOT sent.`, msg.message_id);
  const sc = parseStageCommand(text);
  if (sc) return stageFromTelegram(cfg, chatId, msg, conv, sc);
  if (name === 'release') { await releaseChat(integration, cfg, conv, ref, memberName(from)); return say(cfg, chatId, `↩️ You released chat #${ref}. It is back in the team group.`); }
  if (name === 'resolve' || name === 'close') {
    await setStatus(conv, 'closed');
    await db('telegram_assignments').where({ integration_id: integration.id, conversation_id: conv.id }).delete();
    await redrawGroupCard(integration, cfg, conv.id);
    return say(cfg, chatId, `✅ Chat #${ref} resolved.`);
  }
  if (command) return say(cfg, chatId, PRIVATE_HELP);
  if (!text) return say(cfg, chatId, 'Only text replies can be sent to website visitors.', msg.message_id);
  if ((await getEntitlements(conv.org_id)).restricted) return say(cfg, chatId, '⚠️ This workspace is restricted.', msg.message_id);
  if (conv.status !== 'open') await db('conversations').where({ id: conv.id }).update({ status: 'open', updated_at: now() });
  await postMessage({ ...conv, status: 'open' }, { sender_type: 'agent', sender_id: null, sender_name: memberName(from), body: text.slice(0, 5000), via: 'telegram' });
  await setFocus(integration, from, conv.id, 'reply');
  await tg(cfg.bot_token, 'setMessageReaction', { chat_id: chatId, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: '👍' }] }).catch(() => {});
}

// ------------------------------------------------------------------ buttons (callback queries) & update processing

/** Remember who is in the group, so "Assign Agent" can offer them as choices. */
async function recordMember(integration, user) {
  if (!user || user.is_bot) return;
  const row = { tg_username: user.username || null, tg_name: memberName(user), last_seen_at: now() };
  const n = await db('telegram_members').where({ integration_id: integration.id, tg_user_id: String(user.id) }).update(row);
  if (!n) await db('telegram_members').insert({ id: uuid(), org_id: integration.org_id, integration_id: integration.id, tg_user_id: String(user.id), ...row, created_at: now() }).catch(() => {});
}

/** Entry point for every Telegram update (webhook or polling). Each update_id is processed once. */
export async function processUpdate(integration, update) {
  if (update?.update_id !== undefined) {
    try { await db('telegram_updates').insert({ integration_id: integration.id, update_id: update.update_id, created_at: now() }); } catch { return; } // duplicate delivery
  }
  const cfg = fromJson(integration.config, {});
  const from = update.message?.from || update.callback_query?.from;
  const chat = update.message?.chat || update.callback_query?.message?.chat;
  if (from && chat && String(chat.id) === cfg.chat_id) await recordMember(integration, from);
  if (update.callback_query) return handleCallback(integration, update.callback_query);
  return handleUpdate(integration, update);
}

/** Refresh the latest card of a conversation in the team group (status line: who is handling it). */
async function redrawGroupCard(integration, cfg, conversationId) {
  if (!cfg.chat_id) return;
  const link = await db('telegram_links').where({ integration_id: integration.id, chat_id: String(cfg.chat_id), conversation_id: conversationId, kind: 'message' })
    .orderBy('created_at', 'desc').orderBy('tg_message_id', 'desc').first();
  if (link) await redrawCard(integration, cfg, link.chat_id, link.tg_message_id);
}

async function redrawCard(integration, cfg, chatId, tgMessageId) {
  const link = await db('telegram_links').where({ integration_id: integration.id, chat_id: chatId, tg_message_id: tgMessageId }).first();
  if (!link || link.kind !== 'message') return;
  const conv = await db('conversations').where({ id: link.conversation_id }).first();
  // Cards sent before message ids were stored: show the customer's latest message instead of an empty one.
  const message = (link.message_id ? await db('messages').where({ id: link.message_id }).first() : null)
    || await db('messages').where({ conversation_id: conv.id, sender_type: 'visitor' }).orderBy('created_at', 'desc').first();
  const card = await buildCard(integration, conv, link.ref, message || { body: '' }, { first: false });
  await tg(cfg.bot_token, 'editMessageText', { chat_id: chatId, message_id: tgMessageId, text: card.text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: card.reply_markup })
    .catch((e) => { if (!/not modified/i.test(e.message)) console.error('[telegram] redraw failed:', e.message); });
}

async function setStatus(conv, status) {
  await db('conversations').where({ id: conv.id }).update({ status, ...(status === 'closed' ? { closed_at: now() } : {}), updated_at: now() });
  bus.emit('conversation.updated', { orgId: conv.org_id, conversation: await db('conversations').where({ id: conv.id }).first() });
}

export async function handleCallback(integration, cq) {
  const cfg = fromJson(integration.config, {});
  const answer = (text, alert = false, url) => tg(cfg.bot_token, 'answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: alert, ...(url ? { url } : {}) })
    .catch((e) => console.error(`[telegram] button answer failed (${cq.data}):`, e.message));
  const send = (body) => tg(cfg.bot_token, 'sendMessage', { chat_id: String(cq.message?.chat?.id), ...body })
    .catch((e) => { console.error(`[telegram] button message failed (${cq.data}):`, e.message); return null; });
  const chatId = String(cq.message?.chat?.id ?? '');
  const from = cq.from || {};
  // Buttons work in the linked team group, and in an agent's own private chat with the bot.
  const inPrivate = !!cq.message && cq.message.chat?.type === 'private' && chatId === String(from.id) && chatId !== String(cfg.chat_id);
  if (!cq.message || (chatId !== cfg.chat_id && !inPrivate)) return answer('This chat is not linked to the support desk.', true);
  const [action, refStr, arg] = String(cq.data || '').split(':');
  const ref = Number(refStr);
  const link = await db('telegram_links').where({ integration_id: integration.id, chat_id: chatId, ref }).first()
    || (inPrivate ? await db('telegram_links').where({ integration_id: integration.id, ref }).first() : null);
  const conv = link ? await db('conversations').where({ id: link.conversation_id, org_id: integration.org_id }).first() : null;
  if (!conv) return answer('This conversation no longer exists.', true);
  const me = { tg_user_id: String(from.id), tg_username: from.username || null, tg_name: memberName(from) };
  const v = conv.visitor_id ? await db('visitors').where({ id: conv.visitor_id }).first() : null;
  const who = visitorLabel(v);
  const current = await assignmentFor(integration.id, conv.id);
  const cardId = cq.message.message_id;
  const ownedByOther = current && !isMine(current, from);
  // In a private chat, only the agent handling the chat can use its buttons (History is always allowed).
  if (inPrivate && action !== 'h' && ownedByOther) return answer(`Chat #${ref} is now handled by ${assigneeLabel(current)}.`, true);
  const restoreKeyboard = async () => (inPrivate
    ? tg(cfg.bot_token, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cardId, reply_markup: privateKeyboard(ref, await stageOf(await db('conversations').where({ id: conv.id }).first())) }).catch(() => {})
    : redrawCard(integration, cfg, chatId, cardId));

  switch (action) {
    case 't':
    case 'r': { // Reply (Take) — the agent owns the chat and continues it in a private chat; nobody else can answer it
      if (inPrivate) { await setFocus(integration, from, conv.id, 'reply'); return answer(`Type your reply to ${who}`); }
      if (ownedByOther) return answer(`🔒 Chat #${ref} is being handled by ${current.tg_name || current.tg_username}. Ask them to transfer it to you, or tap 🕘 History to read it.`, true);
      if (cfg.chat_type === 'private') { // the desk itself is a private chat: just aim typed messages at this chat
        await setFocus(integration, from, conv.id, 'reply');
        return answer(`Type your message — it goes to ${who} (#${ref})`);
      }
      const reached = current
        ? (await setFocus(integration, from, conv.id, 'reply'), await openPrivateSession(integration, cfg, me, conv, ref, { intro: '🔒 You are handling this chat' }))
        : await claimChat(integration, cfg, from, conv, ref, { announce: true });
      // Open the private chat with the bot (Telegram lets a button jump to t.me/bot?start=…). If the agent never pressed START, this is how they do it.
      return answer(reached ? `Chat #${ref} is now in your private chat with @${cfg.bot_username}` : `Press START in the bot chat to answer #${ref}`, false, startLink(cfg, ref));
    }
    case 'as': { // Assign / transfer — show the list of group members
      if (!inPrivate && ownedByOther) return answer(`Chat #${ref} is being handled by ${current.tg_name || current.tg_username}. Only they can transfer it.`, true);
      const members = (await db('telegram_members').where({ integration_id: integration.id }).orderBy('tg_name').limit(25)).filter((m) => !(inPrivate && m.tg_user_id === me.tg_user_id));
      if (!members.length) return answer('No other team members known yet. Members appear here after they send any message in the team group.', true);
      const rows = []; for (let k = 0; k < members.length; k += 2) rows.push(members.slice(k, k + 2).map((m) => ({ text: `${current && current.tg_user_id === m.tg_user_id ? '✔️ ' : ''}${m.tg_name || m.tg_username}`, callback_data: `au:${ref}:${m.tg_user_id}` })));
      rows.push([{ text: '« Back', callback_data: `bk:${ref}` }]);
      await answer(current ? 'Transfer to…' : 'Assign to…');
      return tg(cfg.bot_token, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cardId, reply_markup: { inline_keyboard: rows } })
        .catch((e) => console.error('[telegram] member picker failed:', e.message));
    }
    case 'au': { // chosen member → they own the chat, in their private chat
      if (!inPrivate && ownedByOther) return answer(`Chat #${ref} is being handled by ${current.tg_name || current.tg_username}. Only they can transfer it.`, true);
      const m = await db('telegram_members').where({ integration_id: integration.id, tg_user_id: String(arg) }).first();
      if (!m) return answer('That member is not known any more.', true);
      await setAssignment(integration, conv.id, { tg_user_id: m.tg_user_id, tg_username: m.tg_username, tg_name: m.tg_name });
      await db('telegram_members').where({ integration_id: integration.id, focus_conversation_id: conv.id }).whereNot({ tg_user_id: m.tg_user_id })
        .update({ focus_conversation_id: null, focus_kind: null, focus_at: null });
      const dm = await openPrivateSession(integration, cfg, m, conv, ref, { intro: `👉 ${me.tg_name} ${current ? 'transferred' : 'assigned'} this chat to you` });
      await answer(`${current ? 'Transferred' : 'Assigned'} to ${m.tg_name || m.tg_username}`);
      if (inPrivate) {
        await tg(cfg.bot_token, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cardId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
        await send({ text: `👉 Chat #${ref} (${who}) is now handled by ${m.tg_name || m.tg_username}. You can no longer reply to it.` });
      }
      await redrawGroupCard(integration, cfg, conv.id);
      return tg(cfg.bot_token, 'sendMessage', { chat_id: cfg.chat_id, parse_mode: 'HTML',
        text: `👉 Chat #${ref} (${h(who)}) ${current ? 'transferred' : 'assigned'} to ${mention(m)} by ${h(me.tg_name)}.${dm ? '' : `\n${mention(m)}, tap the button to answer it in your private chat.`}`,
        ...(dm ? {} : { reply_markup: { inline_keyboard: [[{ text: `💬 Open chat #${ref}`, url: startLink(cfg, ref) }]] } }) }).catch((e) => console.error('[telegram]', e.message));
    }
    case 'st': { // Sales pipeline: Interested / Quotation / Won / Lost
      if (!SALES_BUTTONS.some(([k]) => k === arg)) return answer('Unknown button.', true);
      const before = await stageOf(conv);
      const done = await markFromChat(conv, { id: null, name: `${me.tg_name} (Telegram)` }, { stage: arg });
      await answer(before === arg ? `Already ${stageLabel(arg)}` : `✅ ${who} → ${stageLabel(arg)}`);
      await restoreKeyboard();
      if (before === arg) return;
      const cmd = { quotation: '/quote', won: '/won' }[arg];
      const amount = done.deal_value ? ` · Rs ${Number(done.deal_value).toLocaleString('en-US')}` : '';
      return send({ reply_to_message_id: cardId, text: `✅ ${who} → ${stageLabel(arg)}${amount} (by ${me.tg_name})${cmd ? `\nTo ${amount ? 'change' : 'add'} the amount, send: ${cmd} #${ref} 95000` : ''}` });
    }
    case 'bk': await answer(''); return restoreKeyboard();
    case 'sw': await setFocus(integration, from, conv.id, 'reply'); return answer(`Now replying to ${who} (#${ref})`); // switch chat (private /chats list)
    case 'rl': { // Release — back to the group
      if (!current || ownedByOther) return answer('You are not handling this chat.', true);
      await releaseChat(integration, cfg, conv, ref, me.tg_name);
      await answer(`Chat #${ref} released`);
      if (inPrivate) await tg(cfg.bot_token, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cardId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      return inPrivate ? send({ text: `↩️ You released chat #${ref}. It is back in the team group.` }) : null;
    }
    case 'n': { // Note — internal note prompt (never sent to the customer)
      await setFocus(integration, from, conv.id, 'note');
      await answer(`Type the note for #${ref}`);
      const prompt = await send({ parse_mode: 'HTML', reply_to_message_id: cardId,
        text: `📝 ${mention(me)}, type an <b>internal note</b> for chat #${ref} (the customer will not see it):`,
        reply_markup: { force_reply: true, selective: true, input_field_placeholder: `Note for #${ref}` } });
      if (prompt) await db('telegram_links').insert({ id: uuid(), org_id: integration.org_id, integration_id: integration.id, chat_id: chatId, tg_message_id: prompt.message_id, conversation_id: conv.id, ref, kind: 'note_prompt', created_at: now() });
      return;
    }
    case 'rs': await setStatus(conv, 'closed'); await db('telegram_assignments').where({ integration_id: integration.id, conversation_id: conv.id }).delete();
      await answer(`Chat #${ref} resolved`);
      if (inPrivate) {
        await tg(cfg.bot_token, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cardId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
        await send({ text: `✅ Chat #${ref} (${who}) resolved.` });
        return redrawGroupCard(integration, cfg, conv.id);
      }
      return redrawCard(integration, cfg, chatId, cardId);
    case 'ro': await setStatus(conv, 'open'); await answer(`Chat #${ref} reopened`); return redrawCard(integration, cfg, chatId, cardId);
    case 'p': await setStatus(conv, 'pending'); await answer(`Chat #${ref} marked pending`); return redrawCard(integration, cfg, chatId, cardId);
    case 'h': { // customer history
      const msgs = await db('messages as m').leftJoin('users as u', 'u.id', 'm.sender_id').where({ 'm.conversation_id': conv.id }).orderBy('m.created_at', 'desc').limit(15).select('m.*', 'u.name as user_name');
      const prev = v ? Number((await db('conversations').where({ visitor_id: v.id }).whereNot('id', conv.id).count({ c: '*' }).first()).c) : 0;
      const label = { visitor: `👤 ${who}`, agent: '🧑‍💼 Agent', bot: '🤖 Assistant', system: 'ℹ️' };
      const lines = msgs.reverse().map((m) => `${m.is_internal_note ? '📝 Note' : m.sender_type === 'agent' ? `🧑‍💼 ${m.sender_name || m.user_name || 'Agent'}` : label[m.sender_type] || m.sender_type} <i>${h(String(m.created_at).slice(11, 16))}</i>\n${h(plainBody(m.body).slice(0, 300))}`);
      await answer('');
      return send({ parse_mode: 'HTML', reply_to_message_id: cardId, disable_web_page_preview: true,
        text: `🕘 <b>History of chat #${ref}</b> — ${h(who)}${v?.email ? ` (${h(v.email)})` : ''}\nVisits: ${v?.visits ?? 1} · Previous chats: ${prev}\n\n${lines.join('\n\n')}`.slice(0, 4000) });
    }
    default: return answer('');
  }
}

export async function handleWebhook(integrationId, secretHeader, update) {
  const row = await db('integrations').where({ id: integrationId, type: 'telegram' }).first();
  if (!row) return false;
  const cfg = fromJson(row.config, {});
  if (!secretHeader || secretHeader !== cfg.webhook_secret) return false;
  if (row.is_active) await processUpdate(row, update);
  return true;
}

// ------------------------------------------------------------------ wiring

let wired = false;
export function initTelegram() {
  if (wired) return; wired = true;
  // Stage changed anywhere (dashboard, automatic rule, Telegram): the ✔️ on the group card follows.
  bus.on('contact.stage', ({ orgId, conversationId }) => {
    if (conversationId) inOrder(conversationId, async () => { for (const i of await telegramIntegrations({ org_id: orgId, is_active: true })) await redrawGroupCard(i, i.cfg, conversationId); });
  });
  if (!config.isTest) setTimeout(async () => {
    for (const i of await db('integrations').where({ type: 'telegram', is_active: true }).catch(() => [])) { const c = fromJson(i.config, {}); if (c.bot_token) await registerCommands(c.bot_token); }
  }, 5000).unref?.();
  bus.on('message.created', ({ orgId, conversation, message, via }) => {
    if (message.is_internal_note || via === 'telegram') return; // don't echo Telegram's own replies back
    if (message.sender_type === 'visitor') inOrder(conversation.id, () => forwardToTelegram(orgId, conversation, message));
    else if (message.sender_type === 'bot' || (message.sender_type === 'agent' && message.sender_id)) inOrder(conversation.id, () => echoToTelegram(orgId, conversation, message));
  });
}

/** Local development: fetch updates by polling (no public HTTPS URL needed). Run in ONE web process only. */
export function startTelegramPolling({ intervalMs = 2000 } = {}) {
  if (!usePolling() || config.isTest) return () => {};
  let stopped = false;
  const pollOne = async (i) => {
    const updates = await tg(i.cfg.bot_token, 'getUpdates', { offset: i.cfg.update_offset || 0, timeout: 0, allowed_updates: ['message', 'callback_query'] });
    for (const u of updates) {
      const m = u.message; const cq = u.callback_query;
      if (cq) console.log(`[telegram] update ${u.update_id}: button ${JSON.stringify(cq.data)} by ${cq.from?.username || cq.from?.id} on message ${cq.message?.message_id}`);
      else console.log(`[telegram] update ${u.update_id}: chat=${m?.chat?.id ?? '-'} reply=${m?.reply_to_message ? 'yes' : 'no'} text=${JSON.stringify(String(m?.text ?? Object.keys(m || u).join(',')).slice(0, 40))}`);
      try { await processUpdate(await db('integrations').where({ id: i.id }).first(), u); } catch (e) { console.error('[telegram] update failed:', e.message); }
      await saveConfig(i.id, { update_offset: u.update_id + 1 });
    }
  };
  const loop = async () => {
    if (stopped) return;
    try {
      const list = (await telegramIntegrations({ is_active: true })).filter((i) => i.cfg.mode === 'polling');
      await Promise.all(list.map((i) => pollOne(i).catch((e) => console.error('[telegram] poll failed:', e.message))));
    } catch (e) { console.error('[telegram]', e.message); }
    setTimeout(loop, intervalMs).unref();
  };
  setTimeout(loop, 1000).unref();
  console.log('[telegram] polling mode (local development)');
  return () => { stopped = true; };
}
