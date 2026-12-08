import { config } from '../config.js';
import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid, randomString } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { bus } from '../lib/bus.js';
import { getEntitlements } from './entitlements.js';
import { postMessage } from './chat.js';

/**
 * Telegram integration (two-way).
 *  - Every visitor message is forwarded to the workspace's Telegram group/chat by the workspace's own bot.
 *  - Replying to a forwarded message in Telegram sends the reply to the visitor's chat widget.
 * Each workspace connects its own bot (token from @BotFather), so tenants never share a bot.
 * Updates arrive by webhook in production (https APP_URL) or by long polling in local development.
 */

const SECRET_KEYS = ['bot_token', 'webhook_secret', 'password_enc'];
export const maskConfig = (cfg) => Object.fromEntries(Object.entries(cfg || {}).map(([k, v]) => [k, SECRET_KEYS.includes(k) && v ? '••••••' : v]));

export async function tg(token, method, body = {}) {
  const r = await fetch(`${config.telegram.apiBase}/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
  if (!j.ok) throw Object.assign(new Error(j.description || 'Telegram request failed'), { telegram: j });
  return j.result;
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
function cardKeyboard(ref, conv) {
  const resolved = conv.status === 'closed';
  return { inline_keyboard: [
    [{ text: '🙋 Take Chat', callback_data: `t:${ref}` }, { text: '👤 Assign Agent', callback_data: `as:${ref}` }],
    [{ text: '💬 Reply', callback_data: `r:${ref}` }, resolved ? { text: '♻️ Reopen', callback_data: `ro:${ref}` } : { text: '✅ Resolve', callback_data: `rs:${ref}` }],
    [{ text: '⏳ Pending', callback_data: `p:${ref}` }, { text: '📝 Note', callback_data: `n:${ref}` }, { text: '🕘 History', callback_data: `h:${ref}` }],
  ] };
}

/** The formatted notification card for one customer message. */
async function buildCard(integration, conv, ref, message, { first = false } = {}) {
  const [visitor, website] = await Promise.all([
    conv.visitor_id ? db('visitors').where({ id: conv.visitor_id, org_id: conv.org_id }).first() : null,
    db('websites').where({ id: conv.website_id, org_id: conv.org_id }).select('name', 'url').first(),
  ]);
  const lines = [
    `<b>${first ? '🆕 NEW CHAT' : '📩 NEW CUSTOMER MESSAGE'}</b>`,
    '',
    `<b>Website:</b> ${h(website?.name || '—')}`,
    `<b>Customer:</b> ${h(visitor?.name || visitorLabel(visitor))}`,
  ];
  if (visitor?.email) lines.push(`<b>Email:</b> ${h(visitor.email)}`);
  if (visitor?.phone) lines.push(`<b>WhatsApp:</b> <a href="https://wa.me/${h(visitor.phone.replace(/\D/g, ''))}">${h(visitor.phone)}</a>`);
  lines.push(`<b>Message:</b> ${h(String(message?.body ?? '').slice(0, 3000))}`);
  if (visitor?.current_url) lines.push(`<b>Page:</b> ${h(visitor.current_url.slice(0, 300))}`);
  lines.push('', `<i>Conversation #${ref}</i>`, await statusLine(integration, conv));
  return { text: lines.join('\n'), reply_markup: cardKeyboard(ref, conv) };
}

export async function forwardToTelegram(orgId, conversation, message) {
  const list = (await telegramIntegrations({ org_id: orgId, is_active: true }))
    .filter((i) => i.cfg.chat_id && (!i.website_id || i.website_id === conversation.website_id));
  if (!list.length) return;
  const visitorMsgs = Number((await db('messages').where({ conversation_id: conversation.id, sender_type: 'visitor' }).count({ c: '*' }).first()).c);
  const conv = await db('conversations').where({ id: conversation.id }).first();
  await sendToChats(list, orgId, conv, async (i, ref) => buildCard(i, conv, ref, message, { first: visitorMsgs <= 1 }), { kind: 'message', messageId: message.id });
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
  await sendToChats(list, orgId, conversation, `${who} → #{ref}:\n${message.body}`, { kind: 'echo' });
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

const HELP = 'How to answer visitors:\n'
  + '• Just type here — your message goes to the chat you are handling, or to the visitor who wrote last.\n'
  + '• Use Reply on a visitor\'s message to answer that exact person.\n'
  + '• /take — you handle this chat (others are stopped from answering it by accident)\n'
  + '• /assign @username — give the chat to a team member (they get notified)\n'
  + '• /release — unassign the chat\n'
  + '• /chats — list open chats. Every chat has a number (#12): /take 12, /assign 12 @username, /close 12\n'
  + '• /close — close the chat\n'
  + '• Start a message with // to talk to your team only.\n'
  + 'Commands act on the message you Reply to, otherwise on the latest chat.';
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

  const connect = text.match(/^\/(connect|start)(?:@\w+)?(?:\s+(\S+))?/i);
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
  if (command && !['take', 'assign', 'release', 'unassign', 'close', 'chats'].includes(name)) return; // other bots' commands

  if (name === 'chats') {
    const list = await recentChats(integration, chatId);
    if (!list.length) return say(cfg, chatId, 'No open website chats in the last 24 hours.');
    const lines = [];
    for (const c of list) lines.push(`#${await chatRef(integration.id, c.id)} ${convLabel(c)} · ${c.website_name || ''} — ${c.subject ? `"${String(c.subject).slice(0, 40)}"` : ''} ${(a => (a ? `👤 ${assigneeLabel(a)}` : '🟢 unassigned'))(await assignmentFor(integration.id, c.id))}`);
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
    await setAssignment(integration, conv.id, { tg_user_id: String(from.id), tg_username: from.username || null, tg_name: memberName(from) });
    await setFocus(integration, from, conv.id, 'reply');
    return say(cfg, chatId, `🙋 ${memberName(from)} is now handling ${who}.${current && !isMine(current, from) ? ` (was ${assigneeLabel(current)})` : ''} Messages you type go to this visitor.`, msg.message_id);
  }
  if (name === 'assign') {
    const mention = (msg.entities || []).find((e) => e.type === 'text_mention' && e.user); // member without @username, picked from Telegram's mention list
    const username = (arg.match(/@(\w{3,})/) || [])[1];
    if (!mention && !username) return say(cfg, chatId, 'Who should handle it? Use /assign @username (or /take to handle it yourself).', msg.message_id);
    const target = mention ? { tg_user_id: String(mention.user.id), tg_username: mention.user.username || null, tg_name: memberName(mention.user) } : { tg_username: username, tg_name: `@${username}` };
    await setAssignment(integration, conv.id, target);
    return say(cfg, chatId, `👉 ${who} is assigned to ${target.tg_username ? `@${target.tg_username}` : target.tg_name}. Just type to answer — your messages go to this visitor.`, msg.message_id);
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
  if (implicit && current && !isMine(current, from)) {
    // Someone else owns the latest chat: don't answer it by accident.
    return say(cfg, chatId, `🔒 ${who} is being handled by ${assigneeLabel(current)} — your message was NOT sent.\nUse Reply on the visitor's message to answer anyway, or /take to take over.`, msg.message_id);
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
  const answer = (text, alert = false) => tg(cfg.bot_token, 'answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: alert })
    .catch((e) => console.error(`[telegram] button answer failed (${cq.data}):`, e.message));
  const send = (body) => tg(cfg.bot_token, 'sendMessage', { chat_id: String(cq.message?.chat?.id), ...body })
    .catch((e) => { console.error(`[telegram] button message failed (${cq.data}):`, e.message); return null; });
  const chatId = String(cq.message?.chat?.id ?? '');
  if (!cq.message || chatId !== cfg.chat_id) return answer('This chat is not linked to the support desk.', true);
  const [action, refStr, arg] = String(cq.data || '').split(':');
  const ref = Number(refStr);
  const link = await db('telegram_links').where({ integration_id: integration.id, chat_id: chatId, ref }).first();
  const conv = link ? await db('conversations').where({ id: link.conversation_id, org_id: integration.org_id }).first() : null;
  if (!conv) return answer('This conversation no longer exists.', true);
  const from = cq.from || {};
  const me = { tg_user_id: String(from.id), tg_username: from.username || null, tg_name: memberName(from) };
  const v = conv.visitor_id ? await db('visitors').where({ id: conv.visitor_id }).first() : null;
  const who = visitorLabel(v);
  const current = await assignmentFor(integration.id, conv.id);
  const cardId = cq.message.message_id;

  switch (action) {
    case 't': { // Take chat — refuse if someone else already has it (prevents two agents grabbing the same chat)
      if (current && !isMine(current, from)) return answer(`Already taken by ${current.tg_name || current.tg_username}. Ask them, or use Assign Agent to transfer.`, true);
      await setFocus(integration, from, conv.id, 'reply');
      if (current) return answer(`You are handling #${ref} — just type to reply to ${who}.`);
      await setAssignment(integration, conv.id, me);
      await answer(`You are handling #${ref} — just type to reply to ${who}.`);
      await redrawCard(integration, cfg, chatId, cardId);
      return send({ parse_mode: 'HTML', text: `🙋 ${mention(me)} took chat #${ref} (${h(who)}). Messages they type now go to this customer.` });
    }
    case 'as': { // Assign / transfer — show the list of group members
      const members = await db('telegram_members').where({ integration_id: integration.id }).orderBy('tg_name').limit(24);
      if (!members.length) return answer('No team members known yet. Members appear here after they send any message in this group.', true);
      const rows = []; for (let k = 0; k < members.length; k += 2) rows.push(members.slice(k, k + 2).map((m) => ({ text: `${current && current.tg_user_id === m.tg_user_id ? '✔️ ' : ''}${m.tg_name || m.tg_username}`, callback_data: `au:${ref}:${m.tg_user_id}` })));
      rows.push([{ text: '« Back', callback_data: `bk:${ref}` }]);
      await answer(current ? 'Transfer to…' : 'Assign to…');
      return tg(cfg.bot_token, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cardId, reply_markup: { inline_keyboard: rows } })
        .catch((e) => console.error('[telegram] member picker failed:', e.message));
    }
    case 'au': { // chosen member
      const m = await db('telegram_members').where({ integration_id: integration.id, tg_user_id: String(arg) }).first();
      if (!m) return answer('That member is not known any more.', true);
      await setAssignment(integration, conv.id, { tg_user_id: m.tg_user_id, tg_username: m.tg_username, tg_name: m.tg_name });
      await answer(`Assigned to ${m.tg_name || m.tg_username}`);
      await redrawCard(integration, cfg, chatId, cardId);
      return send({ parse_mode: 'HTML', text: `👉 Chat #${ref} (${h(who)}) ${current ? 'transferred' : 'assigned'} to ${mention(m)} by ${h(me.tg_name)}.` });
    }
    case 'bk': await answer(''); return redrawCard(integration, cfg, chatId, cardId);
    case 'r':
    case 'n': { // Reply / Note — ask for the text with a reply prompt aimed at the person who pressed
      const isNote = action === 'n';
      // From now on this member's typed messages go to this chat (whether or not they use Telegram's reply box).
      await setFocus(integration, from, conv.id, isNote ? 'note' : 'reply');
      await answer(isNote ? `Type the note for #${ref}` : `Type your message — it goes to ${who} (#${ref})`);
      const prompt = await send({ parse_mode: 'HTML', reply_to_message_id: cardId,
        text: isNote ? `📝 ${mention(me)}, type an <b>internal note</b> for chat #${ref} (the customer will not see it):`
          : `✍️ ${mention(me)}, type your reply to <b>${h(who)}</b> (chat #${ref}). Everything you type now goes to this customer.`,
        reply_markup: { force_reply: true, selective: true, input_field_placeholder: isNote ? `Note for #${ref}` : `Message to ${who}`.slice(0, 64) } });
      if (prompt) await db('telegram_links').insert({ id: uuid(), org_id: integration.org_id, integration_id: integration.id, chat_id: chatId, tg_message_id: prompt.message_id, conversation_id: conv.id, ref, kind: isNote ? 'note_prompt' : 'reply_prompt', created_at: now() });
      return;
    }
    case 'rs': await setStatus(conv, 'closed'); await db('telegram_assignments').where({ integration_id: integration.id, conversation_id: conv.id }).delete();
      await answer(`Chat #${ref} resolved`); return redrawCard(integration, cfg, chatId, cardId);
    case 'ro': await setStatus(conv, 'open'); await answer(`Chat #${ref} reopened`); return redrawCard(integration, cfg, chatId, cardId);
    case 'p': await setStatus(conv, 'pending'); await answer(`Chat #${ref} marked pending`); return redrawCard(integration, cfg, chatId, cardId);
    case 'h': { // customer history
      const msgs = await db('messages').where({ conversation_id: conv.id }).orderBy('created_at', 'desc').limit(15);
      const prev = v ? Number((await db('conversations').where({ visitor_id: v.id }).whereNot('id', conv.id).count({ c: '*' }).first()).c) : 0;
      const label = { visitor: `👤 ${who}`, agent: '🧑‍💼 Agent', bot: '🤖 Assistant', system: 'ℹ️' };
      const lines = msgs.reverse().map((m) => `${m.is_internal_note ? '📝 Note' : label[m.sender_type] || m.sender_type} <i>${h(String(m.created_at).slice(11, 16))}</i>\n${h(String(m.body).slice(0, 300))}`);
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
