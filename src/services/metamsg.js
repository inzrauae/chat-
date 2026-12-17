import crypto from 'node:crypto';
import { config } from '../config.js';
import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid, randomString, safeEqual } from '../lib/crypto.js';
import { AppError, badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { bus } from '../lib/bus.js';
import { encryptSecret, decryptSecret } from './email.js';
import { publicMessage, postMessage } from './chat.js';
import { connectionAlert } from './notifications.js';

/**
 * Facebook Messenger + Instagram Direct (Meta Messenger Platform). One connected Facebook Page is an
 * `integrations` row of type `meta_page`; if an Instagram professional account is linked to the Page,
 * its Direct messages come in through the same connection. Meta posts messages to /api/webhooks/meta
 * (signed with the app secret); they become conversations in the 💬 Inbox with channel `messenger` or
 * `instagram`. Agent replies (dashboard or Telegram) are sent back on the same channel. Replies are
 * allowed within 24 hours of the customer's last message; after that Meta refuses them and the agent
 * gets an internal note. The Page token and app secret are encrypted at rest and never returned.
 */
const TYPE = 'meta_page';
const GRAPH = () => `https://graph.facebook.com/${process.env.META_GRAPH_VERSION || process.env.WHATSAPP_GRAPH_VERSION || 'v24.0'}`;
export const webhookUrl = () => `${config.appUrl}/api/webhooks/meta`;
const LIMIT = { messenger: 2000, instagram: 1000 }; // max characters per message

/** Requests "sent" to Meta while running tests. */
export const testOutbox = [];

async function graph(token, method, path, body) {
  if (config.isTest) {
    testOutbox.push({ method, path, body });
    if (method === 'GET' && path.startsWith('/me?')) return { id: '5550001112223', name: 'Test Page' };
    if (method === 'GET' && path.includes('instagram_business_account')) return { id: path.split('/')[1].split('?')[0], name: 'Test Page', access_token: 'page-token-from-meta', instagram_business_account: { id: '17841400000000001', username: 'test.shop' } };
    if (method === 'GET') return path.includes('username') ? { name: 'Nimali Perera', username: 'nimali' } : { first_name: 'Kasun', last_name: 'Silva' };
    if (body?.recipient?.id === 'expired-user') { const e = new Error('This message is sent outside of allowed window.'); e.code = 10; e.subcode = 2018278; throw e; }
    return { recipient_id: body?.recipient?.id, message_id: `m_test-${uuid()}`, success: true };
  }
  const res = await fetch(`${GRAPH()}${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = new Error(data.error?.error_user_msg || data.error?.message || `Meta API error ${res.status}`);
    e.code = data.error?.code; e.subcode = data.error?.error_subcode; e.status = res.status;
    throw e;
  }
  return data;
}

/** A short explanation of a Messenger / Instagram API error for the dashboard. */
function friendly(e) {
  if (e.code === 190 || e.status === 401) return 'The Page access token is invalid or has expired. Create a new one (a System User token never expires) and save it here.';
  if (e.subcode === 2018278 || e.subcode === 2534022 || /outside of allowed window/i.test(e.message || '')) return 'More than 24 hours have passed since the customer last wrote, so Meta does not allow a reply. Ask the customer to send you a message, then reply again.';
  if (e.code === 551 || e.subcode === 1545041) return 'This person is not available right now (they may have blocked the Page or deleted their account).';
  if (e.code === 100 && /page/i.test(e.message || '')) return 'Meta did not accept the Page ID. Copy it again from your Facebook Page → About → Page transparency.';
  if (e.code === 10 || e.code === 200 || e.code === 230) return 'The token is missing a permission. It needs pages_messaging, pages_manage_metadata and pages_show_list (and instagram_basic + instagram_manage_messages for Instagram).';
  return String(e.message || e).slice(0, 300);
}

// ------------------------------------------------------------------ settings
const publicPage = (r) => {
  const { page_token_enc: t, app_secret_enc: s, ...rest } = fromJson(r.config, {});
  return { id: r.id, is_active: !!r.is_active, website_id: r.website_id, created_at: r.created_at, ...rest, has_token: !!t, has_app_secret: !!s, webhook_url: webhookUrl() };
};
const allPages = (where = {}) => db('integrations').where({ type: TYPE, ...where });

export async function listPages(orgId) {
  const sites = Object.fromEntries((await db('websites').where({ org_id: orgId }).select('id', 'name')).map((w) => [w.id, w.name]));
  return (await allPages({ org_id: orgId }).orderBy('created_at')).map((r) => ({ ...publicPage(r), website_name: sites[r.website_id] || null }));
}
async function pageRow(orgId, id) {
  const r = await allPages({ org_id: orgId, id }).first();
  if (!r) throw notFound('Facebook Page not found');
  return r;
}
async function saveConfig(id, patch) {
  const r = await db('integrations').where({ id }).first(); if (!r) return;
  await db('integrations').where({ id }).update({ config: toJson({ ...fromJson(r.config, {}), ...patch }), updated_at: now() });
}

/** Connect (or update) a Facebook Page, and its linked Instagram account if there is one. The token is checked with Meta before saving. */
export async function savePage(orgId, input, actor, id = null) {
  const existing = id ? await pageRow(orgId, id) : null;
  const prev = existing ? fromJson(existing.config, {}) : {};
  const website = await db('websites').where({ org_id: orgId, id: input.website_id || existing?.website_id || '' }).first();
  if (!website) throw badRequest('Choose the website these Messenger and Instagram chats belong to.');
  let token = input.page_token?.trim() || decryptSecret(prev.page_token_enc);
  if (!token) throw badRequest('Paste the Page access token.');
  const secret = input.app_secret?.trim() || decryptSecret(prev.app_secret_enc);
  if (!secret) throw badRequest('Paste the App secret (Meta app → App settings → Basic).');

  let pageId = String(input.page_id || prev.page_id || '').trim();
  if (pageId && !/^\d{5,25}$/.test(pageId)) throw badRequest('The Page ID is digits only. Find it on your Facebook Page → About → Page transparency.');
  let info;
  try {
    if (!pageId) pageId = String((await graph(token, 'GET', '/me?fields=id,name')).id || ''); // a Page token knows its own Page
    if (!/^\d{5,25}$/.test(pageId)) throw badRequest('Enter the Page ID.');
    info = await graph(token, 'GET', `/${pageId}?fields=name,access_token,instagram_business_account{id,username}`);
  } catch (e) { if (e instanceof AppError) throw e; throw badRequest(friendly(e)); }
  if (info.access_token) token = info.access_token; // a user / System User token was given: use the Page's own token
  const clash = (await allPages()).find((r) => r.id !== id && fromJson(r.config, {}).page_id === pageId);
  if (clash) throw badRequest('This Facebook Page is already connected.');

  let subscribeError = null;
  try { await graph(token, 'POST', `/${pageId}/subscribed_apps`, { subscribed_fields: ['messages', 'messaging_postbacks'] }); } catch (e) { subscribeError = friendly(e); }
  const ig = info.instagram_business_account || null;
  const c = {
    ...prev, page_id: pageId, page_name: info.name || prev.page_name || '',
    ig_id: ig?.id || null, ig_username: ig?.username || null,
    messenger_enabled: input.messenger_enabled ?? prev.messenger_enabled ?? true,
    instagram_enabled: input.instagram_enabled ?? prev.instagram_enabled ?? true,
    page_token_enc: encryptSecret(token), app_secret_enc: encryptSecret(secret),
    verify_token: prev.verify_token || `fb_${randomString(24)}`, verified_at: now(),
    last_error: subscribeError ? `Subscribing the Page to your app failed: ${subscribeError}` : null,
  };
  const row = { config: toJson(c), website_id: website.id, is_active: true, updated_at: now() };
  if (existing) await db('integrations').where({ id }).update(row);
  else { id = uuid(); await db('integrations').insert({ id, org_id: orgId, type: TYPE, ...row, created_at: now() }); }
  await audit({ orgId, actorId: actor.id, action: 'integration.meta_page_saved', targetType: 'integration', targetId: id, meta: { page: c.page_name, instagram: c.ig_username } });
  return publicPage(await db('integrations').where({ id }).first());
}
export async function setPageActive(orgId, id, active) {
  await pageRow(orgId, id);
  await db('integrations').where({ id }).update({ is_active: !!active, updated_at: now() });
  return publicPage(await db('integrations').where({ id }).first());
}
export async function deletePage(orgId, id, actor) {
  await pageRow(orgId, id);
  await db('integrations').where({ id }).delete();
  await db('conversations').where({ org_id: orgId, meta_id: id }).update({ meta_id: null });
  await audit({ orgId, actorId: actor.id, action: 'integration.meta_page_removed', targetType: 'integration', targetId: id });
}

// ------------------------------------------------------------------ webhook
/** Meta's one-time check when the webhook URL is saved: echo the challenge if the verify token is one of ours. */
export async function verifyWebhook(query) {
  if (query['hub.mode'] !== 'subscribe' || !query['hub.verify_token']) return null;
  const rows = await allPages();
  const hit = rows.find((r) => safeEqual(String(fromJson(r.config, {}).verify_token || ''), String(query['hub.verify_token'])));
  return hit ? String(query['hub.challenge'] ?? '') : null;
}

const validSignature = (raw, header, secret) => {
  if (!secret || !header?.startsWith('sha256=')) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
  return safeEqual(expected, header);
};

/** A webhook delivery from Meta. Returns false when the signature does not match any connected Page. */
export async function handleWebhook(raw, signature) {
  let payload; try { payload = JSON.parse(raw.toString('utf8')); } catch { return false; }
  const channel = { page: 'messenger', instagram: 'instagram' }[payload.object];
  if (!channel) return true;
  const rows = await allPages();
  const key = channel === 'messenger' ? 'page_id' : 'ig_id';
  const byId = new Map(rows.map((r) => [String(fromJson(r.config, {})[key] || ''), r]));
  let ok = false;
  for (const entry of payload.entry || []) {
    const row = byId.get(String(entry.id || ''));
    if (!row) continue;
    const c = fromJson(row.config, {});
    if (!validSignature(raw, signature, decryptSecret(c.app_secret_enc))) continue;
    ok = true;
    if (!row.is_active || c[`${channel}_enabled`] === false) continue;
    for (const ev of entry.messaging || []) {
      try { await ingestEvent(row, channel, ev); } catch (e) { console.error(`[${channel}] incoming message failed:`, e.message); }
    }
  }
  return ok;
}

const MEDIA = { image: '📷 Photo', video: '🎬 Video', audio: '🎤 Voice message', file: '📄 File', ig_reel: '🎬 Reel', reel: '🎬 Reel', story_mention: '📣 Mentioned you in their story', share: '🔗 Shared a post', template: '🔗 Shared a post', fallback: '🔗 Link' };
/** Readable text for an incoming Messenger / Instagram event, or '' to skip it. */
export function eventText(ev) {
  if (ev.postback) return ev.postback.title || ev.postback.payload || '';
  const m = ev.message;
  if (!m || m.is_echo || m.is_deleted) return '';
  const parts = [];
  if (m.text) parts.push(m.text);
  for (const a of m.attachments || []) {
    const url = a.payload?.url || '';
    if (a.type === 'location' && a.payload?.coordinates) { const { lat, long } = a.payload.coordinates; parts.push(`📍 Location\nhttps://maps.google.com/?q=${lat},${long}`); continue; }
    if (a.type === 'image' && a.payload?.sticker_id) { parts.push('🙂 Sticker'); continue; }
    parts.push(`${MEDIA[a.type] || '📎 Attachment'}${url ? `: ${url}` : ''}`);
  }
  if (!parts.length && m.reply_to?.story) parts.push(`↩️ Replied to your story${m.reply_to.story.url ? `: ${m.reply_to.story.url}` : ''}`);
  return parts.join('\n');
}

/** The customer's name, looked up once when they first write (needs Meta's profile permission; skipped if refused). */
async function profileName(row, channel, userId) {
  try {
    const token = decryptSecret(fromJson(row.config, {}).page_token_enc);
    if (channel === 'instagram') { const p = await graph(token, 'GET', `/${userId}?fields=name,username`); return p.name || (p.username ? `@${p.username}` : null); }
    const p = await graph(token, 'GET', `/${userId}?fields=first_name,last_name`);
    return [p.first_name, p.last_name].filter(Boolean).join(' ') || null;
  } catch { return null; }
}

/** Turn one incoming Messenger / Instagram event into a conversation message. Returns the message, or null when skipped. */
export async function ingestEvent(row, channel, ev) {
  const userId = String(ev.sender?.id || '');
  const mid = ev.message?.mid || (ev.postback ? `pb_${ev.postback.mid || `${userId}_${ev.timestamp}`}` : null);
  if (!userId || !mid) return null;
  if (await db('messages').where({ org_id: row.org_id, meta_mid: mid }).first()) return null; // Meta retries deliveries
  const body = eventText(ev).trim().slice(0, 10000);
  if (!body) return null;
  const website = await db('websites').where({ id: row.website_id }).first();
  if (!website) return null;
  const socialId = `${channel === 'instagram' ? 'ig' : 'fb'}:${userId}`;

  let visitor = await db('visitors').where({ website_id: website.id, social_id: socialId }).orderBy('created_at').first();
  if (!visitor) {
    const name = (await profileName(row, channel, userId))?.slice(0, 200) || null;
    visitor = { id: uuid(), org_id: website.org_id, website_id: website.id, token_hash: crypto.randomBytes(32).toString('hex'), name, social_id: socialId,
      user_agent: channel === 'instagram' ? 'Instagram' : 'Messenger', page_views: 0, visits: 0, last_seen_at: now(), created_at: now() };
    await db('visitors').insert(visitor);
  }

  let conv = await db('conversations').where({ org_id: row.org_id, meta_id: row.id, visitor_id: visitor.id, channel }).whereIn('status', ['open', 'pending']).orderBy('created_at', 'desc').first();
  let created = false;
  if (!conv) {
    conv = { id: uuid(), org_id: row.org_id, website_id: website.id, visitor_id: visitor.id, contact_id: visitor.contact_id, department_id: website.department_id, meta_id: row.id,
      assigned_user_id: null, status: 'open', channel, bot_active: false, subject: body.split('\n')[0].slice(0, 120), tags: toJson([]), last_message_at: now(), created_at: now() };
    await db('conversations').insert(conv);
    created = true;
  }
  const msg = { id: uuid(), org_id: row.org_id, conversation_id: conv.id, sender_type: 'visitor', sender_id: visitor.id, sender_name: visitor.name, body, attachments: toJson([]), meta_mid: mid, created_at: now() };
  await db('messages').insert(msg);
  await db('conversations').where({ id: conv.id }).update({ last_message_at: now(), status: 'open', closed_at: null });
  await db('visitors').where({ id: visitor.id }).update({ last_seen_at: now() });
  await saveConfig(row.id, { [`${channel}_last_message_at`]: now() }); // the dashboard folds the webhook help away once messages arrive
  const fresh = await db('conversations').where({ id: conv.id }).first();
  if (created) bus.emit('conversation.created', { orgId: row.org_id, conversation: fresh });
  bus.emit('message.created', { orgId: row.org_id, conversation: fresh, message: publicMessage(msg) });
  return msg;
}

// ------------------------------------------------------------------ replies
/** Split text into pieces of at most n characters, preferring line breaks and spaces. */
export function chunks(text, n) {
  const out = []; let s = String(text);
  while (s.length > n) {
    let cut = s.lastIndexOf('\n', n); if (cut < n * 0.5) cut = s.lastIndexOf(' ', n); if (cut < n * 0.5) cut = n;
    out.push(s.slice(0, cut).trimEnd()); s = s.slice(cut).trimStart();
  }
  if (s) out.push(s);
  return out;
}

/** Send an agent's reply in a Messenger / Instagram conversation. */
export async function sendMetaReply(conversation, message) {
  const row = await allPages({ id: conversation.meta_id }).first();
  if (!row) return false;
  const c = fromJson(row.config, {});
  const channel = conversation.channel === 'instagram' ? 'instagram' : 'messenger';
  const visitor = conversation.visitor_id ? await db('visitors').where({ id: conversation.visitor_id }).first() : null;
  const to = String(visitor?.social_id || '').split(':')[1];
  if (!to) return false;
  const files = (message.attachments || []).map((a) => `📎 ${a.name || 'file'}: ${a.url?.startsWith('http') ? a.url : `${config.appUrl}${a.url || ''}`}`);
  const text = [message.body, ...files].filter(Boolean).join('\n');
  if (!text) return false;
  const name = channel === 'instagram' ? 'Instagram' : 'Messenger';
  try {
    const token = decryptSecret(c.page_token_enc);
    let first = null;
    for (const part of chunks(text, LIMIT[channel])) {
      const r = await graph(token, 'POST', `/${c.page_id}/messages`, { recipient: { id: to }, messaging_type: 'RESPONSE', message: { text: part } });
      first = first || r.message_id;
    }
    if (first) await db('messages').where({ id: message.id }).update({ meta_mid: first });
    if (c.last_error) await saveConfig(row.id, { last_error: null });
    return true;
  } catch (e) {
    const why = friendly(e);
    if (e.code === 190 || e.status === 401) { await saveConfig(row.id, { last_error: why, last_error_at: now() }); await connectionAlert(row, c.last_error, `${name} (${c.page_name || 'Facebook Page'})`, why); }
    await postMessage(conversation, { sender_type: 'system', body: `⚠️ This reply could not be sent on ${name}. ${why}`, is_internal_note: true });
    return false;
  }
}

// ------------------------------------------------------------------ wiring
const queues = new Map(); // conversation id → promise chain, so replies arrive in the order they were written
let wired = false;
export function initMetaMessaging() {
  if (wired) return; wired = true;
  bus.on('message.created', ({ conversation, message }) => {
    if (!conversation?.meta_id || message.sender_type !== 'agent' || message.is_internal_note) return;
    const next = (queues.get(conversation.id) || Promise.resolve()).then(() => sendMetaReply(conversation, message)).catch((e) => console.error('[meta] reply failed:', e.message));
    queues.set(conversation.id, next);
    next.finally(() => { if (queues.get(conversation.id) === next) queues.delete(conversation.id); });
  });
}
