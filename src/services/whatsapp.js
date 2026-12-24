import crypto from 'node:crypto';
import fs from 'node:fs';
import { config } from '../config.js';
import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid, randomString, safeEqual } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { bus } from '../lib/bus.js';
import { encryptSecret, decryptSecret } from './email.js';
import { publicMessage, postMessage, postReplyParts, updateVisitorIdentity, sendAutoReply, inChatHistory, fillReply, asksForDetails, DEFAULT_WIDGET, AUTO_REPLY_ID } from './chat.js';
import { connectionAlert } from './notifications.js';
import { fileForDownload, filesAsText, saveUpload, extensionFor, MAX_BYTES } from './files.js';
import { formReply, formText, onFormSubmitted, sendReplyWithForm } from './waforms.js';

/**
 * WhatsApp channel (Meta WhatsApp Cloud API). Each connected number is an `integrations` row of type
 * `whatsapp_cloud`. Meta posts incoming messages to /api/webhooks/whatsapp (signed with the app secret);
 * they become conversations in the 💬 Inbox. When an agent replies (dashboard or Telegram), the reply is
 * sent back on WhatsApp. Replies are free within 24 hours of the customer's last message; after that,
 * WhatsApp only accepts approved template messages, and the agent is told so in an internal note.
 * The access token and app secret are encrypted at rest and never returned.
 */
const TYPE = 'whatsapp_cloud';
const GRAPH = () => `https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION || 'v24.0'}`;
export const webhookUrl = () => `${config.appUrl}/api/webhooks/whatsapp`;

/** Requests "sent" to Meta while running tests. */
export const testOutbox = [];
/** Other features (marketing campaigns) plug in here: `incoming(row, info)` for each customer message, `status(row, s)` for each delivery status, `calls(row, call, contacts)` for each WhatsApp call event (wacalls.js). */
export const waHooks = { incoming: [], status: [], calls: [] };

export async function graph(token, method, path, body) {
  if (config.isTest) {
    testOutbox.push({ method, path, body });
    if (path.endsWith('/media')) { const f = body.get('file'); if (f.name.startsWith('upload-fails')) throw new Error('Media upload error'); return { id: `media-${f.name}` }; }
    if (method === 'GET' && path.includes('/message_templates')) return { data: testTemplates };
    if (method === 'POST' && path.endsWith('/flows')) return { id: `flow-${uuid()}`, success: true, validation_errors: [] };
    if (method === 'GET') return { id: path.split('/')[1]?.split('?')[0], display_phone_number: '+94 70 139 0139', verified_name: 'Test Shop', messaging_limit_tier: 'TIER_1K' };
    if (method === 'POST' && path.endsWith('/message_templates')) { testTemplates.push({ name: body.name, language: body.language, category: body.category, status: 'PENDING', components: body.components }); return { id: `tpl-${uuid()}`, status: 'PENDING', category: body.category }; }
    if (body?.type === 'template' && body.to === '94000000001') { const e = new Error('Message undeliverable'); e.code = 131026; throw e; }
    if (body?.type === 'template' && body.to === '94000000002') { const e = new Error('Business eligibility payment issue'); e.code = 131042; throw e; }
    if (body?.to === '94000000000') { const e = new Error('Re-engagement message'); e.code = 131047; throw e; }
    if (body?.to === '94000000003') { const e = new Error('Error validating access token'); e.code = 190; throw e; }
    return { success: true, messages: [{ id: `wamid.test-${uuid()}` }] };
  }
  const form = body instanceof FormData; // a file upload: fetch sets the content type itself
  const res = await fetch(`${GRAPH()}${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body && !form ? { 'Content-Type': 'application/json' } : {}) },
    body: form ? body : body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(form ? 60000 : 20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = new Error(data.error?.error_data?.details || data.error?.message || `WhatsApp API error ${res.status}`);
    e.code = data.error?.code; e.status = res.status;
    throw e;
  }
  return data;
}

/** Message templates "stored at Meta" while running tests. */
export const testTemplates = [];

/** A short explanation of a WhatsApp API error for the dashboard. */
export function friendly(e) {
  if (e.code === 190 || e.status === 401) return 'The access token is invalid or has expired. Create a permanent token (System User) in Meta Business settings and save it here.';
  if (e.code === 131047) return 'More than 24 hours have passed since the customer last wrote, so WhatsApp only allows approved template messages. Ask the customer to send you a message, then reply again.';
  if (e.code === 131026) return 'The message could not be delivered (the number may not use WhatsApp, or has an old app version).';
  if (e.code === 100 || e.code === 33) return 'WhatsApp did not accept the Phone number ID. Copy it again from Meta → WhatsApp → API Setup.';
  if (e.code === 10 || e.code === 200) return 'The access token does not have the whatsapp_business_messaging permission.';
  if (e.code === 131042) return 'Meta needs a payment method before it sends marketing messages. Add one in WhatsApp Manager → Account tools → Payment methods, then resume the campaign.';
  if (e.code === 131049) return 'Meta did not deliver this marketing message, to protect the customer from receiving too many (it may succeed in a later campaign).';
  if (e.code === 131050) return 'This customer has stopped marketing messages from businesses on WhatsApp.';
  if (e.code === 131048) return 'Meta is limiting this number because too many customers blocked or reported its messages. Pause, review your template and audience, and try again later.';
  if (e.code === 132000) return 'The number of values does not match the {{placeholders}} in the template.';
  if (e.code === 132001) return 'Meta cannot find this template in the chosen language. Check that it is approved for this WhatsApp number.';
  if (e.code === 132015 || e.code === 132016) return 'Meta paused or disabled this template because of low quality. Create a new template.';
  if (e.code === 130429 || e.code === 131056 || e.code === 80007) return 'WhatsApp is limiting how fast this number can send. Sending continues automatically.';
  return String(e.message || e).slice(0, 300);
}

// ------------------------------------------------------------------ settings
const publicNumber = (r) => {
  const { access_token_enc: t, app_secret_enc: s, ...rest } = fromJson(r.config, {});
  return { id: r.id, is_active: !!r.is_active, website_id: r.website_id, created_at: r.created_at, ...rest, has_token: !!t, has_app_secret: !!s, webhook_url: webhookUrl() };
};
const allNumbers = (where = {}) => db('integrations').where({ type: TYPE, ...where });

export async function listNumbers(orgId) {
  const sites = Object.fromEntries((await db('websites').where({ org_id: orgId }).select('id', 'name')).map((w) => [w.id, w.name]));
  return (await allNumbers({ org_id: orgId }).orderBy('created_at')).map((r) => ({ ...publicNumber(r), website_name: sites[r.website_id] || null }));
}
/** A connected number of this workspace, with its decrypted token (server-side use only). */
export async function numberForOrg(orgId, id) {
  const r = await allNumbers({ org_id: orgId, id }).first();
  if (!r) return null;
  const c = fromJson(r.config, {});
  return { row: r, config: c, token: decryptSecret(c.access_token_enc) };
}
async function numberRow(orgId, id) {
  const r = await allNumbers({ org_id: orgId, id }).first();
  if (!r) throw notFound('WhatsApp number not found');
  return r;
}
async function saveConfig(id, patch) {
  const r = await db('integrations').where({ id }).first(); if (!r) return;
  await db('integrations').where({ id }).update({ config: toJson({ ...fromJson(r.config, {}), ...patch }), updated_at: now() });
}

/** Connect (or update) a WhatsApp number: the token is checked with Meta before saving. */
export async function saveNumber(orgId, input, actor, id = null) {
  const existing = id ? await numberRow(orgId, id) : null;
  const prev = existing ? fromJson(existing.config, {}) : {};
  const phoneNumberId = String(input.phone_number_id || prev.phone_number_id || '').trim();
  if (!/^\d{6,25}$/.test(phoneNumberId)) throw badRequest('Enter the Phone number ID from Meta → WhatsApp → API Setup (digits only, not the phone number itself).');
  const clash = (await allNumbers()).find((r) => r.id !== id && fromJson(r.config, {}).phone_number_id === phoneNumberId);
  if (clash) throw badRequest('This WhatsApp number is already connected.');
  const website = await db('websites').where({ org_id: orgId, id: input.website_id || existing?.website_id || '' }).first();
  if (!website) throw badRequest('Choose the website these WhatsApp chats belong to.');
  const token = input.access_token?.trim() || decryptSecret(prev.access_token_enc);
  if (!token) throw badRequest('Paste the access token.');
  const secret = input.app_secret?.trim() || decryptSecret(prev.app_secret_enc);
  if (!secret) throw badRequest('Paste the App secret (Meta app → App settings → Basic).');

  let info;
  try { info = await graph(token, 'GET', `/${phoneNumberId}?fields=display_phone_number,verified_name`); } catch (e) { throw badRequest(friendly(e)); }
  const wabaId = String(input.waba_id ?? prev.waba_id ?? '').trim();
  let subscribeError = null;
  if (wabaId) { // makes Meta deliver this business account's messages to our webhook
    try { await graph(token, 'POST', `/${wabaId}/subscribed_apps`); } catch (e) { subscribeError = friendly(e); }
  }
  const c = {
    ...prev, phone_number_id: phoneNumberId, waba_id: wabaId || null,
    display_phone: info.display_phone_number || prev.display_phone || '', verified_name: info.verified_name || prev.verified_name || '',
    access_token_enc: encryptSecret(token), app_secret_enc: encryptSecret(secret),
    verify_token: prev.verify_token || `wa_${randomString(24)}`, verified_at: now(), last_error: subscribeError ? `Subscribing the business account failed: ${subscribeError}` : null,
  };
  const row = { config: toJson(c), website_id: website.id, is_active: true, updated_at: now() };
  if (existing) await db('integrations').where({ id }).update(row);
  else { id = uuid(); await db('integrations').insert({ id, org_id: orgId, type: TYPE, ...row, created_at: now() }); }
  await audit({ orgId, actorId: actor.id, action: 'integration.whatsapp_saved', targetType: 'integration', targetId: id, meta: { phone: c.display_phone } });
  return publicNumber(await db('integrations').where({ id }).first());
}
export async function setNumberActive(orgId, id, active) {
  await numberRow(orgId, id);
  await db('integrations').where({ id }).update({ is_active: !!active, updated_at: now() });
  return publicNumber(await db('integrations').where({ id }).first());
}
export async function deleteNumber(orgId, id, actor) {
  await numberRow(orgId, id);
  await db('integrations').where({ id }).delete();
  await db('conversations').where({ org_id: orgId, whatsapp_id: id }).update({ whatsapp_id: null });
  await audit({ orgId, actorId: actor.id, action: 'integration.whatsapp_removed', targetType: 'integration', targetId: id });
}

// ------------------------------------------------------------------ webhook
/** Meta's one-time check when the webhook URL is saved: echo the challenge if the verify token is one of ours. */
export async function verifyWebhook(query) {
  if (query['hub.mode'] !== 'subscribe' || !query['hub.verify_token']) return null;
  const rows = await allNumbers();
  const hit = rows.find((r) => safeEqual(String(fromJson(r.config, {}).verify_token || ''), String(query['hub.verify_token'])));
  return hit ? String(query['hub.challenge'] ?? '') : null;
}

const validSignature = (raw, header, secret) => {
  if (!secret || !header?.startsWith('sha256=')) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
  return safeEqual(expected, header);
};

/** A webhook delivery from Meta. Returns false when the signature does not match any connected number. */
export async function handleWebhook(raw, signature) {
  let payload; try { payload = JSON.parse(raw.toString('utf8')); } catch { return false; }
  if (payload.object !== 'whatsapp_business_account') return true;
  const rows = await allNumbers();
  const byPhoneId = new Map(rows.map((r) => [fromJson(r.config, {}).phone_number_id, r]));
  let ok = false;
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      if (change.field !== 'messages' && change.field !== 'smb_message_echoes' && change.field !== 'calls') continue;
      const v = change.value || {};
      const row = byPhoneId.get(String(v.metadata?.phone_number_id || ''));
      if (!row) continue;
      if (!validSignature(raw, signature, decryptSecret(fromJson(row.config, {}).app_secret_enc))) continue;
      ok = true;
      if (!row.is_active) continue;
      if (change.field === 'calls') { // a customer's WhatsApp call: wacalls.js
        for (const c of v.calls || []) for (const fn of waHooks.calls) await Promise.resolve(fn(row, c, v.contacts || [])).catch((e) => console.error('[whatsapp] call event failed:', e.message));
        continue;
      }
      for (const e of v.message_echoes || []) { // sent from the WhatsApp Business app on the phone (same number, "coexistence")
        try { await ingestEcho(row, e); } catch (err) { console.error('[whatsapp] phone app message failed:', err.message); }
      }
      const names = Object.fromEntries((v.contacts || []).map((c) => [c.wa_id, c.profile?.name]));
      const userIds = Object.fromEntries((v.contacts || []).filter((c) => c.user_id).map((c) => [c.wa_id, c.user_id]));
      for (const m of v.messages || []) {
        try { await ingestMessage(row, m, names[m.from], m.from_user_id || userIds[m.from]); } catch (e) { console.error('[whatsapp] incoming message failed:', e.message); }
      }
      for (const s of v.statuses || []) {
        for (const fn of waHooks.status) await Promise.resolve(fn(row, s)).catch((e) => console.error('[whatsapp] status hook failed:', e.message));
        if (s.status === 'failed') await deliveryFailed(row, s).catch(() => {});
      }
    }
  }
  return ok;
}

const MEDIA = { image: '📷 Photo', video: '🎬 Video', audio: '🎤 Voice message', voice: '🎤 Voice message', document: '📄 Document', sticker: '🙂 Sticker' };
/** Readable text for any kind of incoming WhatsApp message. */
export function messageText(m) {
  switch (m.type) {
    case 'text': return m.text?.body || '';
    case 'image': case 'video': case 'audio': case 'voice': case 'document': case 'sticker': {
      const media = m[m.type] || {};
      const label = `${MEDIA[m.type]}${media.filename ? `: ${media.filename}` : ''}`;
      return `${media.caption ? `${media.caption}\n\n` : ''}${label} (open WhatsApp on your phone to see it)`;
    }
    case 'location': { const l = m.location || {}; return `📍 Location${l.name ? `: ${l.name}` : ''}${l.address ? `, ${l.address}` : ''}\nhttps://maps.google.com/?q=${l.latitude},${l.longitude}`; }
    case 'contacts': return `👤 Contact card: ${(m.contacts || []).map((c) => [c.name?.formatted_name, ...(c.phones || []).map((p) => p.phone)].filter(Boolean).join(' ')).join('; ')}`;
    case 'button': return m.button?.text || '';
    case 'interactive': return formText(m) || m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '';
    case 'reaction': return m.reaction?.emoji ? `Reacted ${m.reaction.emoji}` : '';
    default:
      console.log(`[whatsapp] message type "${m.type}" is not shown in the inbox${m.errors?.[0] ? ` (${m.errors[0].code}: ${String(m.errors[0].error_data?.details || m.errors[0].title || '').slice(0, 160)})` : ''}`);
      return '(A message type this inbox cannot show. Open WhatsApp on your phone to see it.)';
  }
}

/** Media "stored at Meta" while running tests: media id → { mime, buffer }. */
export const testMedia = new Map();
const MEDIA_NAMES = { image: 'photo', video: 'video', audio: 'voice-message', voice: 'voice-message', document: 'document', sticker: 'sticker' };

/**
 * Fetch the photo / file of an incoming WhatsApp message from Meta and save it like a chat upload, so it shows in the chat.
 * Meta gives a short-lived download link per media id (needs the access token). Returns the attachments, or [] when it
 * cannot be fetched (then the message keeps the "open WhatsApp on your phone" text).
 */
async function downloadMedia(row, m, uploader) {
  const media = MEDIA[m.type] ? m[m.type] : null;
  if (!media?.id) return [];
  try {
    let mime, buffer;
    if (config.isTest) {
      const t = testMedia.get(media.id);
      if (!t) throw new Error('no test media');
      ({ mime, buffer } = t);
    } else {
      const token = decryptSecret(fromJson(row.config, {}).access_token_enc);
      const info = await graph(token, 'GET', `/${encodeURIComponent(media.id)}`);
      if (!info.url) throw new Error('WhatsApp returned no download link');
      if (info.file_size > MAX_BYTES) throw new Error('file too large');
      const res = await fetch(info.url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`download failed (${res.status})`);
      buffer = Buffer.from(await res.arrayBuffer());
      mime = info.mime_type || media.mime_type || res.headers.get('content-type');
    }
    const ext = extensionFor(mime || media.mime_type);
    if (!ext) throw new Error(`file type ${mime} is not kept`);
    // The customer's file name when there is one, always with the extension of its real type (that decides how it is served).
    const base = String(media.filename || '').trim().replace(/\.[^.]*$/, '') || MEDIA_NAMES[m.type];
    const name = `${base}.${ext}`;
    return [await saveUpload(row.org_id, uploader, { name, buffer })];
  } catch (e) {
    console.error('[whatsapp] could not fetch the message file:', e.message);
    return [];
  }
}

/** The text of a message whose file was saved: the caption, or just "📷 Photo" (the file shows below it). */
const textWithFile = (m) => { const media = m[m.type] || {}; return String(media.caption || '').trim() || `${MEDIA[m.type]}${media.filename ? `: ${media.filename}` : ''}`; };

/**
 * A message that was edited or deleted on WhatsApp (by the customer, or by the team in the phone app): the message already in
 * the chat is changed. An edit of a message this inbox never saw comes back as `fresh`: the edited text, to add as a message.
 * Returns null when the message is not an edit or a deletion.
 */
async function applyChange(row, m) {
  if (m.type !== 'edit' && m.type !== 'revoke') return null;
  const change = m[m.type] || {};
  const old = change.original_message_id ? await db('messages').where({ org_id: row.org_id, wa_message_id: change.original_message_id }).first() : null;
  if (!old) return { fresh: m.type === 'edit' && change.message?.type ? { ...m, ...change.message, id: m.id } : null };
  const DELETED = '🚫 Deleted on WhatsApp';
  if (String(old.body).startsWith(DELETED)) return { done: true };
  let body;
  if (m.type === 'revoke') body = `${DELETED}${old.body ? `: ${old.body}` : ''}`;
  else {
    const e = change.message || {};
    body = fromJson(old.attachments, []).length ? textWithFile(e) : messageText(e).replace(' (open WhatsApp on your phone to see it)', '').trim();
  }
  if (!body || body === old.body) return { done: true };
  await db('messages').where({ id: old.id }).update({ body: body.slice(0, 10000), updated_at: now() });
  const conv = await db('conversations').where({ id: old.conversation_id }).first();
  if (conv) bus.emit('conversation.updated', { orgId: row.org_id, conversation: conv }); // the open chat is drawn again
  return { done: true };
}

/** Turn one incoming WhatsApp message into a conversation message. Returns the message, or null when skipped. */
export async function ingestMessage(row, m, profileName, waUserId) {
  if (!m?.id || !m.from) return null;
  const change = await applyChange(row, m);
  if (change) { if (!change.fresh) return null; m = { ...change.fresh, from: m.from }; }
  if (await db('messages').where({ org_id: row.org_id, wa_message_id: m.id }).first()) return null; // Meta retries deliveries
  let body = messageText(m).trim().slice(0, 10000);
  if (!body) return null;
  const website = await db('websites').where({ id: row.website_id }).first();
  if (!website) return null;
  const phone = `+${String(m.from).replace(/\D/g, '')}`;
  const name = String(profileName || '').trim().slice(0, 200) || null;

  // Visitor + CRM contact for the customer's WhatsApp number.
  let visitor = await db('visitors').where({ website_id: website.id, phone }).orderBy('created_at').first();
  if (!visitor) {
    visitor = { id: uuid(), org_id: website.org_id, website_id: website.id, token_hash: crypto.randomBytes(32).toString('hex'), name, phone, user_agent: 'WhatsApp', page_views: 0, visits: 0, last_seen_at: now(), created_at: now() };
    await db('visitors').insert(visitor);
  }
  visitor = await updateVisitorIdentity(visitor, { phone, name: visitor.name || name });
  if (waUserId && visitor.wa_user_id !== String(waUserId)) await db('visitors').where({ id: visitor.id }).update({ wa_user_id: String(waUserId).slice(0, 150) });

  let conv = await db('conversations').where({ org_id: row.org_id, whatsapp_id: row.id, visitor_id: visitor.id }).whereIn('status', ['open', 'pending']).orderBy('created_at', 'desc').first();
  let created = false;
  if (!conv) {
    conv = { id: uuid(), org_id: row.org_id, website_id: website.id, visitor_id: visitor.id, contact_id: visitor.contact_id, department_id: website.department_id, whatsapp_id: row.id,
      assigned_user_id: null, status: 'open', channel: 'whatsapp', bot_active: false, subject: body.split('\n')[0].slice(0, 120), tags: toJson([]), last_message_at: now(), created_at: now() };
    await db('conversations').insert(conv);
    created = true;
  }
  const files = await downloadMedia(row, m, { type: 'visitor', id: visitor.id });
  if (files.length) body = textWithFile(m).slice(0, 10000);
  const msg = { id: uuid(), org_id: row.org_id, conversation_id: conv.id, sender_type: 'visitor', sender_id: visitor.id, sender_name: name, body, attachments: toJson(files), wa_message_id: m.id, created_at: now() };
  await db('messages').insert(msg);
  await db('conversations').where({ id: conv.id }).update({ last_message_at: now(), status: 'open', closed_at: null });
  await db('visitors').where({ id: visitor.id }).update({ last_seen_at: now() });
  await saveConfig(row.id, { last_message_at: now() }); // the dashboard folds the webhook help away once messages arrive
  let fresh = await db('conversations').where({ id: conv.id }).first();
  for (const fn of waHooks.incoming) await Promise.resolve(fn(row, { phone: String(m.from).replace(/\D/g, ''), text: body, conversation: fresh, created, visitor })).catch((e) => console.error('[whatsapp] incoming hook failed:', e.message));
  fresh = await db('conversations').where({ id: conv.id }).first();
  if (created) bus.emit('conversation.created', { orgId: row.org_id, conversation: fresh });
  bus.emit('message.created', { orgId: row.org_id, conversation: fresh, message: publicMessage(msg) });
  await whatsappAutoReply(fresh, website, visitor, m, msg).catch((e) => console.error('[whatsapp] auto reply failed:', e.message));
  return msg;
}

// ------------------------------------------------------------------ automatic reply with language buttons
export const LANG_PROMPT = 'Please choose your language 👇\nකරුණාකර ඔබේ භාෂාව තෝරන්න 👇\nதயவுசெய்து உங்கள் மொழியைத் தேர்ந்தெடுக்கவும் 👇';
export const LANG_BUTTONS = [['lang_si', 'සිංහල'], ['lang_en', 'English'], ['lang_ta', 'தமிழ்']];
/** A typed answer to the language question: the button text, the language's name, or 1 / 2 / 3. */
const TYPED_LANG = { si: ['සිංහල', 'sinhala', 'sinhalese', 'singhala', '1'], en: ['english', 'ඉංග්‍රීසි', 'ஆங்கிலம்', '2'], ta: ['தமிழ்', 'tamil', 'දෙමළ', '3'] };
const typedLang = (text) => { const t = String(text || '').trim().toLowerCase().replace(/[.!]+$/, ''); return Object.keys(TYPED_LANG).find((k) => TYPED_LANG[k].includes(t)) || null; };

/**
 * Does a first message in this inbox look like a new customer's enquiry? Customers who chatted on the phone before the number was
 * connected here have no history in the inbox, so their first message here is often "Thank you for the update", "Any update?",
 * a photo or a reply to an old message: those must not get the language question. New customers write "Hello! Can I get more info
 * on this?" (a Facebook ad), the website's WhatsApp button text, a greeting, or ask for prices / details.
 */
const GREETING = /^(h+i+|h+e+l+o+|helo|hey+|hai|hy|dear|good (morning|afternoon|evening|day)|ayubowan|ආයුබෝවන්|හලෝ|வணக்கம்)(\s+(there|sir|madam|team|all))?[\s!.,?🙏😊👋]*$/iu;
const ENQUIRY = /\b(info|information|know more|more about|details?|interested|inquiry|enquiry)\b|තොරතුරු|විස්තර|දැනගන්න|தகவல்|விவரம்/i;
export function looksLikeNewEnquiry(m, text, cfg = {}) {
  if (m.context?.id || m.context?.from) return false; // a reply to an earlier message (one this inbox has never seen)
  if (m.referral) return true; // came from a click-to-WhatsApp ad
  if (m.type !== 'text') return false; // a photo, voice message, reaction…: the team looks first
  const t = String(text || '').trim();
  return GREETING.test(t) || ENQUIRY.test(t) || asksForDetails(t, cfg.auto_reply_words);
}

/**
 * The website's automatic reply on WhatsApp. With language buttons on: a new customer's first message (nothing earlier in the chat
 * history) gets the buttons; tapping one (or typing the language) sends the reply in that language. Otherwise: the price / details reply.
 */
async function whatsappAutoReply(conv, website, visitor, m, msg) {
  const cfg = { ...DEFAULT_WIDGET, ...fromJson(website.widget_config, {}) };
  const form = formReply(m); // a submitted WhatsApp form (see waforms.js)
  if (form) return form.conversationId === conv.id || !form.conversationId ? onFormSubmitted(conv, website, form) : null;
  if (!cfg.auto_reply_on || !cfg.wa_language_buttons) return sendAutoReply(conv, website, visitor, msg.body);
  const bot = (body, via) => postMessage(conv, { sender_type: 'bot', sender_id: AUTO_REPLY_ID, sender_name: cfg.agent_name || 'Support team', body, via });

  // The answer to the language question (only in a chat where it was asked, and before the reply was sent).
  const id = m.type === 'interactive' ? m.interactive?.button_reply?.id : null;
  const lang = /^lang_(si|en|ta)$/.test(id || '') ? id.slice(5) : typedLang(msg.body);
  if (lang) {
    const asked = await db('messages').where({ conversation_id: conv.id, sender_type: 'bot', sender_id: AUTO_REPLY_ID }).orderBy('created_at', 'desc').first('body');
    if (asked?.body?.startsWith(LANG_PROMPT)) {
      const template = String({ si: cfg.auto_reply_message_si, ta: cfg.auto_reply_message_ta }[lang] || cfg.auto_reply_message || '').trim();
      const text = template ? fillReply(template, { name: visitor?.name, website: website.name, lang }) : '';
      if (text && cfg.wa_form_on) return sendReplyWithForm(conv, website, cfg, text, lang); // the last part with the details form button
      if (text) return postReplyParts(conv, text, { sender_type: 'bot', sender_id: AUTO_REPLY_ID, sender_name: cfg.agent_name || 'Support team', via: 'auto_reply' });
    }
    return null;
  }
  // A new customer's first message: ask for the language.
  if (await inChatHistory(conv, visitor, { customerMessagesExcept: msg.id })) return null;
  if (!looksLikeNewEnquiry(m, msg.body, cfg)) return null; // maybe a customer from before the number was connected here: the team answers
  const prompt = await bot(`${LANG_PROMPT}\n\n${LANG_BUTTONS.map(([, t]) => `[${t}]`).join(' ')}`, 'auto_reply_lang');
  return sendWhatsAppReply(conv, prompt, { interactive: { type: 'button', body: { text: LANG_PROMPT }, action: { buttons: LANG_BUTTONS.map(([bid, title]) => ({ type: 'reply', reply: { id: bid, title } })) } } });
}

/**
 * A message the team sent from the WhatsApp Business app on the phone (a number used in the app and here at the same time).
 * It is shown in the chat as a reply from "WhatsApp app", so the conversation is complete; it is not sent again.
 */
export async function ingestEcho(row, e) {
  if (!e?.id) return null;
  console.log(`[whatsapp] message from the phone app: type "${e.type}", ${e.to ? 'with' : 'without'} the customer's number`); // never the text or the number
  if (await db('messages').where({ org_id: row.org_id, wa_message_id: e.id }).first()) return null;
  const { to, to_user_id: toUserId } = e;
  const change = await applyChange(row, e);
  if (change) { if (!change.fresh) return null; e = change.fresh; }
  const raw = messageText(e).replace(' (open WhatsApp on your phone to see it)', '').trim();
  const body = raw.slice(0, 10000);
  if (!body) return null;
  const website = await db('websites').where({ id: row.website_id }).first();
  if (!website) return null;
  // Meta may leave the number out and give only WhatsApp's id of the customer, known from their own messages.
  const phone = to ? `+${String(to).replace(/\D/g, '')}` : null;
  let visitor = await db('visitors').where({ website_id: website.id, ...(phone ? { phone } : { wa_user_id: String(toUserId || '-') }) }).orderBy('created_at').first();
  if (!visitor && !phone) { console.error('[whatsapp] a message from the phone app is not shown: Meta gave no phone number and the customer is not known here'); return null; }
  if (!visitor) {
    visitor = { id: uuid(), org_id: website.org_id, website_id: website.id, token_hash: crypto.randomBytes(32).toString('hex'), phone, user_agent: 'WhatsApp', page_views: 0, visits: 0, last_seen_at: now(), created_at: now() };
    await db('visitors').insert(visitor);
    visitor = await updateVisitorIdentity(visitor, { phone });
  }
  if (toUserId && visitor.wa_user_id !== String(toUserId)) await db('visitors').where({ id: visitor.id }).update({ wa_user_id: String(toUserId).slice(0, 150) });
  let conv = await db('conversations').where({ org_id: row.org_id, whatsapp_id: row.id, visitor_id: visitor.id }).orderBy('created_at', 'desc').first();
  let created = false;
  if (!conv || conv.status === 'closed') {
    if (conv?.status === 'closed') await db('conversations').where({ id: conv.id }).update({ status: 'open', closed_at: null });
    else {
      conv = { id: uuid(), org_id: row.org_id, website_id: website.id, visitor_id: visitor.id, contact_id: visitor.contact_id, department_id: website.department_id, whatsapp_id: row.id,
        assigned_user_id: null, status: 'open', channel: 'whatsapp', bot_active: false, subject: body.split('\n')[0].slice(0, 120), tags: toJson([]), last_message_at: now(), created_at: now() };
      await db('conversations').insert(conv); created = true;
    }
  }
  const files = await downloadMedia(row, e, { type: 'agent', id: null });
  const msg = { id: uuid(), org_id: row.org_id, conversation_id: conv.id, sender_type: 'agent', sender_id: null, sender_name: 'WhatsApp app', body: files.length ? textWithFile(e).slice(0, 10000) : body, attachments: toJson(files), wa_message_id: e.id, created_at: now() };
  await db('messages').insert(msg);
  await db('conversations').where({ id: conv.id }).update({ last_message_at: now() });
  const fresh = await db('conversations').where({ id: conv.id }).first();
  if (created) bus.emit('conversation.created', { orgId: row.org_id, conversation: fresh });
  bus.emit('message.created', { orgId: row.org_id, conversation: fresh, message: { ...publicMessage(msg), from_phone_app: true } });
  return msg;
}

/** WhatsApp reports that a reply we sent could not be delivered. */
async function deliveryFailed(row, s) {
  const msg = await db('messages').where({ org_id: row.org_id, wa_message_id: s.id }).first();
  if (!msg) return;
  const conv = await db('conversations').where({ id: msg.conversation_id }).first();
  const err = s.errors?.[0] || {};
  const why = friendly({ code: err.code, message: err.error_data?.details || err.message || err.title || 'Unknown error' });
  await postMessage(conv, { sender_type: 'system', body: `⚠️ WhatsApp could not deliver the reply "${String(msg.body).slice(0, 60)}". ${why}`, is_internal_note: true });
}

// ------------------------------------------------------------------ replies
/** How WhatsApp can show this file itself, or null when it only accepts a link to it. */
function waKind(f) {
  if (/^image\/(jpeg|png)$/.test(f.mime)) return f.size <= 5 * 1024 * 1024 ? 'image' : 'document';
  return /^(application\/(pdf|msword|vnd\.(ms-|openxmlformats-).*)|text\/plain)$/.test(f.mime) ? 'document' : null;
}

/** Upload a message's files to WhatsApp. Files it does not take, or that fail to upload, come back in `links`. */
async function uploadFiles(token, phoneId, attachments) {
  const ready = [], links = [];
  for (const a of attachments || []) {
    const f = a.id ? await fileForDownload(a.id) : null;
    const kind = f && waKind(f);
    if (!kind) { links.push(a); continue; }
    try {
      const form = new FormData();
      form.append('messaging_product', 'whatsapp');
      form.append('type', f.mime);
      form.append('file', new Blob([await fs.promises.readFile(f.abs)], { type: f.mime }), f.name);
      const { id } = await graph(token, 'POST', `/${phoneId}/media`, form);
      if (!id) throw new Error('WhatsApp returned no file id');
      ready.push({ type: kind, [kind]: { id, ...(kind === 'document' ? { filename: f.name } : {}) } });
    } catch (e) {
      if (e.code === 190 || e.status === 401) throw e;
      console.error('[whatsapp] file upload failed, sending a link:', e.message);
      links.push(a);
    }
  }
  return { ready, links };
}

/** Send an agent's reply in a WhatsApp conversation. Photos and documents go as real files, with the text as caption. */
export async function sendWhatsAppReply(conversation, message, { interactive = null } = {}) {
  const row = await allNumbers({ id: conversation.whatsapp_id }).first();
  if (!row) return false;
  const c = fromJson(row.config, {});
  const visitor = conversation.visitor_id ? await db('visitors').where({ id: conversation.visitor_id }).first() : null;
  const to = String(visitor?.phone || '').replace(/\D/g, '');
  if (!to) return false;
  if (!message.body && !message.attachments?.length) return false;
  try {
    const token = decryptSecret(c.access_token_enc);
    const { ready, links } = await uploadFiles(token, c.phone_number_id, message.attachments);
    const text = [message.body, filesAsText(links, config.appUrl)].filter(Boolean).join('\n').slice(0, 4096);
    const parts = [...ready];
    if (interactive) parts.splice(0, parts.length, { type: 'interactive', interactive }); // reply buttons (the language question)
    else if (text && ready.length && text.length <= 1024) parts[0] = { ...ready[0], [ready[0].type]: { ...ready[0][ready[0].type], caption: text } };
    else if (text) parts.unshift({ type: 'text', text: { body: text, preview_url: true } });
    let wamid = null;
    for (const part of parts) {
      const r = await graph(token, 'POST', `/${c.phone_number_id}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', to, ...part });
      wamid = wamid || r.messages?.[0]?.id;
    }
    if (wamid) await db('messages').where({ id: message.id }).update({ wa_message_id: wamid });
    if (c.last_error) await saveConfig(row.id, { last_error: null });
    return true;
  } catch (e) {
    const why = friendly(e);
    if (e.code === 190 || e.status === 401) { await saveConfig(row.id, { last_error: why, last_error_at: now() }); await connectionAlert(row, c.last_error, `WhatsApp ${c.verified_name || c.display_phone || ''}`.trim(), why); }
    await postMessage(conversation, { sender_type: 'system', body: `⚠️ This reply could not be sent on WhatsApp. ${why}`, is_internal_note: true });
    return false;
  }
}

// ------------------------------------------------------------------ wiring
const queues = new Map(); // conversation id → promise chain, so replies arrive in the order they were written
/** Send a chat message on WhatsApp after the ones already on their way in this chat (e.g. with a form button). */
export function sendQueued(conversation, message, opts) {
  const next = (queues.get(conversation.id) || Promise.resolve()).then(() => sendWhatsAppReply(conversation, message, opts)).catch((e) => console.error('[whatsapp] reply failed:', e.message));
  queues.set(conversation.id, next);
  next.finally(() => { if (queues.get(conversation.id) === next) queues.delete(conversation.id); });
  return next;
}
let wired = false;
export function initWhatsApp() {
  if (wired) return; wired = true;
  bus.on('message.created', ({ conversation, message, via }) => {
    const auto = message.sender_type === 'bot' && (via === 'auto_reply' || via === 'followup'); // the automatic details reply / the follow-up
    if (!conversation?.whatsapp_id || (message.sender_type !== 'agent' && !auto) || message.is_internal_note || message.from_phone_app) return; // already sent from the phone
    const next = (queues.get(conversation.id) || Promise.resolve()).then(() => sendWhatsAppReply(conversation, message)).catch((e) => console.error('[whatsapp] reply failed:', e.message));
    queues.set(conversation.id, next);
    next.finally(() => { if (queues.get(conversation.id) === next) queues.delete(conversation.id); });
  });
}
