import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid, randomString, sha256 } from '../lib/crypto.js';
import { badRequest, forbidden, notFound, tooMany } from '../lib/errors.js';
import { bus } from '../lib/bus.js';
import { getSetting } from '../lib/settings.js';
import { consume, getEntitlements, hasFeature } from './entitlements.js';
import { hit } from './ratelimit.js';
import * as presence from './presence.js';
import { botReply } from './ai.js';
import { runAutomations } from './automation.js';
import { notifyOrgAdmins, notifyUser } from './notifications.js';
import { sendVisitorPush } from './webpush.js';
import { config } from '../config.js';
import { classifySource, isBot, isLocalUrl } from '../lib/traffic.js';
import { lookup as geoLookup } from './geo.js';

export const DEFAULT_WIDGET = {
  brand_color: '#2563eb', position: 'right', welcome_message: 'Hi there! 👋 How can we help you today?',
  offline_message: "We're offline right now. Leave a message and we'll get back to you by email.",
  agent_name: 'Support team', agent_avatar_url: '', logo_url: '', title: 'Chat with us',
  require_email_offline: true, show_agent_avatars: true, launcher_text: '', mobile_enabled: true,
  color_mode: 'auto', // 'auto' = match the colours of the website the widget is on; 'custom' = always brand_color
  prechat_form: true,
  online_badge: '24/7', online_text: "We're online 24/7", show_teaser: true,
  // Instant welcome after the visitor's first message, with the WhatsApp hotline. {name} and {website} are filled in.
  whatsapp_fallback: true, whatsapp_number: config.whatsapp.hotline,
  whatsapp_message: 'Please hold on, or connect with us on WhatsApp 👇', // launcher chip + teaser card // first-time visitors give their name and an email or WhatsApp number before chatting
  // Automatic reply when a customer asks for prices / details (website chat and the website's WhatsApp number). Off until switched on.
  auto_reply_on: false, auto_reply_words: '', auto_reply_message: '',
  // WhatsApp: a new customer's first message gets language buttons (සිංහල / English / தமிழ்); the reply then comes in that language.
  wa_language_buttons: false, auto_reply_message_si: '', auto_reply_message_ta: '',
  // WhatsApp follow-up when the customer goes quiet after getting the details (see followup.js). Off until switched on.
  followup_on: false, followup_hours: 4,
  followup_message: 'Did you get a chance to look at the details? If you have any questions about it, just ask 😊',
  followup_message_si: 'විස්තර බලන්න පුළුවන් වුණාද? මේ ගැන මොනවාහරි ප්‍රශ්න තියෙනවනම් අහන්න 😊',
  followup_message_ta: 'விவரங்களைப் பார்க்க முடிந்ததா? இதைப் பற்றி ஏதாவது கேள்விகள் இருந்தால் கேளுங்கள் 😊',
  // WhatsApp call offer after the automatic details reply; the customer's answer goes to the "Need call" page. Off until switched on.
  // More follow-ups: step 2 N minutes after the first follow-up, step 3 N minutes after step 2 (on when it has a message; --- = separate messages).
  followup2_minutes: 120, followup2_message: '', followup2_message_si: '', followup2_message_ta: '',
  followup3_minutes: 60, followup3_message: '', followup3_message_si: '', followup3_message_ta: '',
  followup4_minutes: 60, followup4_message: '', followup4_message_si: '', followup4_message_ta: '',
  followup_calls: false, // the customer's answer to a follow-up goes to Need call
  calloffer_on: false, calloffer_minutes: 60,
  // WhatsApp form on the last part of the automatic reply (business name, type, demo time); after it: the two messages below (see waforms.js).
  wa_form_on: false, wa_form_kind: 'lead', // 'lead' = business name + type form, 'call' = a box for a time to call
  followup_call_form: false, followup2_call_form: false, followup3_call_form: false, followup4_call_form: false, // a call-time box on that follow-up's last message
  form_after_message: '', form_after_message_si: '', form_after_message_ta: '', form_call_message: '', form_call_message_si: '', form_call_message_ta: '',
  calloffer_message: "If you'd like to know more about this, we can give you a call. Just type a time that suits you here 😊",
  calloffer_message_si: 'ඔයාට මේ ගැන මොනවාහරි තව දැනගන්න ඕනනම් call එකක් ගන්නම්, මට free time එකක් කියන්න 😊',
  calloffer_message_ta: 'இதைப் பற்றி மேலும் தெரிந்துகொள்ள விரும்பினால், நாங்கள் உங்களை call செய்கிறோம். உங்களுக்கு வசதியான நேரத்தை இங்கே type செய்யுங்கள் 😊',
};

/** Words that mean "send me your prices / details" (English, Singlish and Sinhala). Used when a website leaves its own list empty. */
export const AUTO_REPLY_WORDS = 'price, prices, pricing, package, packages, details, detail, rate, rates, how much, cost, charges, quotation, quote, demo, sender id, mask, mila, ganan, gana, මිල, ගාන, ගණන, විස්තර, පැකේජ';
/** Does the message contain one of the words? Latin words match whole words ("rate" not in "separate"); Sinhala words match anywhere. */
export const asksForDetails = (text, words) => matchedWords(text, words, 1).length > 0;
/** The words of the list found in the text (at most `max`), with the same rules as asksForDetails. */
export function matchedWords(text, words, max = 50) {
  const t = String(text || '').toLowerCase(); const out = [];
  if (!t) return out;
  for (const w of new Set(String(words || AUTO_REPLY_WORDS).split(/[,\n]/).map((x) => x.trim().toLowerCase()).filter(Boolean))) {
    const hit = !/^[a-z0-9 .'-]+$/.test(w) ? t.includes(w)
      : new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ +/g, '\\s+')}($|[^a-z0-9])`).test(t);
    if (hit && out.push(w) >= max) break;
  }
  return out;
}
/** Words that mark an incoming email as related to the website's business: its own email list, else its automatic-reply words. */
export const emailKeywords = (website) => { const c = fromJson(website?.widget_config, {}); return String(c.email_keywords || '').trim() || String(c.auto_reply_words || '').trim() || AUTO_REPLY_WORDS; };
/**
 * The website's automatic details reply, when the customer's message asks for prices / details.
 * Careful with customers already in the chat history: it is sent only once ever per customer, and never when the team has already
 * written to them (in the dashboard or from the WhatsApp phone app). A customer = this chat's visitor, or the same CRM contact.
 * In a WhatsApp chat the reply is also sent to the customer's WhatsApp (see initWhatsApp: via 'auto_reply').
 */
export const AUTO_REPLY_ID = 'auto_reply'; // sender_id of the automatic reply, so it is recognised even after its text is changed
/**
 * Is this customer already in the chat history? True when the team has written to them, or they already got an automatic reply
 * (or a bot message with exactly `text`); with `customerMessagesExcept`, also when they wrote any earlier message than that one.
 */
export async function inChatHistory(conv, visitor, { text = null, customerMessagesExcept = null } = {}) {
  const contactId = conv.contact_id || visitor?.contact_id || null;
  return !!(await db('messages as m').join('conversations as c', 'c.id', 'm.conversation_id').where('c.org_id', conv.org_id).where('m.is_internal_note', false)
    .where((q) => { q.where('c.id', conv.id); if (conv.visitor_id) q.orWhere('c.visitor_id', conv.visitor_id); if (contactId) q.orWhere('c.contact_id', contactId); })
    .where((q) => {
      q.where('m.sender_type', 'agent').orWhere({ 'm.sender_type': 'bot', 'm.sender_id': AUTO_REPLY_ID });
      if (text) q.orWhere({ 'm.sender_type': 'bot', 'm.body': text });
      if (customerMessagesExcept) q.orWhere((x) => x.where('m.sender_type', 'visitor').whereNot('m.id', customerMessagesExcept));
    })
    .first('m.id'));
}
/**
 * An automatic reply can be several WhatsApp messages: a line with only --- between them. Each part is its own chat message,
 * sent in order (all with the automatic reply's sender, so the rules above see them as the automatic reply).
 */
export const replyParts = (text) => String(text || '').split(/\r?\n[ \t]*---[ \t]*(?:\r?\n|$)/).map((x) => x.trim()).filter(Boolean);
export async function postReplyParts(conv, text, fields) {
  let last = null;
  for (const body of replyParts(text)) last = await postMessage(conv, { ...fields, body });
  return last;
}
/** Fill {name} and {website}. Without a name: "there" in English, nothing in Sinhala / Tamil ("ආයුබෝවන්!"). */
export function fillReply(template, { name, website, lang = 'en' }) {
  const n = String(name || '').trim();
  return String(template || '').replace(/\{name\}/g, n || (lang === 'en' ? 'there' : '')).replace(/\{website\}/g, website || 'our website').replace(/ +([!,.?])/g, '$1');
}
export async function sendAutoReply(conv, website, visitor, body) {
  const cfg = { ...DEFAULT_WIDGET, ...fromJson(website.widget_config, {}) };
  const template = String(cfg.auto_reply_message || '').trim();
  if (!cfg.auto_reply_on || !template || conv.mailbox_id || !asksForDetails(body, cfg.auto_reply_words)) return null;
  const text = fillReply(template, { name: visitor?.name, website: website.name });
  if (await inChatHistory(conv, visitor, { text })) return null;
  return postReplyParts(conv, text, { sender_type: 'bot', sender_id: AUTO_REPLY_ID, sender_name: cfg.agent_name || 'Support team', via: 'auto_reply' });
}

// ------------------------------------------------------------------ website / widget

export async function websiteByKey(widgetKey) {
  const w = await db('websites').where({ widget_key: widgetKey }).first();
  if (!w || !w.is_active) throw notFound('Unknown website');
  return w;
}

export function originAllowed(website, origin) {
  const allowed = fromJson(website.allowed_origins, []);
  if (!allowed.length || !origin) return true;
  try { const host = new URL(origin).host; return allowed.some((a) => host === a || host.endsWith(`.${a}`)); } catch { return false; }
}

/** Public widget configuration — branding follows the plan's entitlements. */
export async function widgetConfig(website) {
  const ent = await getEntitlements(website.org_id);
  const business = await db('businesses').where({ id: website.business_id }).first();
  const cfg = { ...DEFAULT_WIDGET, ...fromJson(business?.branding, {}), ...fromJson(website.widget_config, {}) };
  const orgBranding = fromJson(ent.org.branding, {});
  const hidePowered = hasFeature(ent, 'remove_branding') || hasFeature(ent, 'white_label');
  const agentsOnline = presence.onlineAgentIds(website.org_id).length > 0;
  const campaigns = ent.features.has('campaigns') ? (await db('campaigns').where({ org_id: website.org_id, is_active: true })
    .andWhere((q) => q.whereNull('website_id').orWhere({ website_id: website.id }))).map((c) => ({ id: c.id, trigger: fromJson(c.trigger, {}), message: c.message })) : [];
  return {
    website_id: website.id, name: website.name, enabled: !ent.restricted,
    ...cfg,
    powered_by: hidePowered ? (hasFeature(ent, 'white_label') && orgBranding.powered_by_text ? { text: orgBranding.powered_by_text, url: orgBranding.powered_by_url || '' } : null)
      : { text: `Powered by ${await getSetting('platform_name')}`, url: '/' },
    agents_online: agentsOnline, ai_enabled: hasFeature(ent, 'ai_chatbot') && !!(await db('knowledge_articles').where({ org_id: website.org_id }).first()),
    campaigns, max_attachment_mb: ent.limits.max_attachment_mb ?? 5,
  };
}

export async function markInstalled(website, pageUrl) {
  const patch = { last_seen_at: now() };
  if (!website.installed_at) patch.installed_at = now();
  await db('websites').where({ id: website.id }).update(patch);
  if (!website.installed_at) bus.emit('website.installed', { orgId: website.org_id, websiteId: website.id, pageUrl });
}

// ------------------------------------------------------------------ visitors

/** Find or create a visitor from the opaque token stored in the visitor's browser. */
export async function identifyVisitor(website, { token, url, title, referrer, userAgent, ip, name, email, fbp, fbc }) {
  let visitor = token ? await db('visitors').where({ token_hash: sha256(token), website_id: website.id }).first() : null;
  let newToken = null;
  // Where this visit came from (organic search, Google Ads, Facebook ads, social, direct…), see lib/traffic.js.
  // Robots (Googlebot, Google's ad checker…) get a session so the page works, but are never counted as traffic.
  const bot = isBot(userAgent) || isLocalUrl(url); // robots, and test copies of the website on a developer's computer
  const src = bot ? { source: 'bot', detail: null, campaign: null, term: null, internal: false } : classifySource({ url, referrer, userAgent });
  const landing = { source: src.source, source_detail: src.detail, utm_campaign: src.campaign, utm_term: src.term || null, landing_url: url?.slice(0, 1000) || null };
  // Facebook's browser IDs (cookies set by the website's Meta Pixel): kept so a lead can be matched by the Conversions API.
  const fbIds = { ...(/^fb\.\d\.\d+\.[\w.-]+$/.test(fbp || '') ? { fbp } : {}), ...(/^fb\.\d\.\d+\.[\w.-]+$/.test(fbc || '') ? { fbc } : {}) };
  let entry = false; // a new visit starts: record it for the traffic-source reports
  // Location from the IP address (local database, see services/geo.js): looked up for new visitors and when the address changes.
  const geoFor = async () => { const g = bot ? null : await geoLookup(ip).catch(() => null); return g ? { country: g.country, region: g.region, city: g.city } : {}; };
  if (!visitor) {
    newToken = `vt_${randomString(32)}`;
    visitor = { id: uuid(), org_id: website.org_id, website_id: website.id, token_hash: sha256(newToken), ip: ip || null, user_agent: userAgent?.slice(0, 500) || null,
      current_url: url?.slice(0, 1000) || null, current_title: title?.slice(0, 300) || null, referrer: referrer?.slice(0, 1000) || null, page_views: 1, visits: 1, last_seen_at: now(), created_at: now(), ...landing, ...fbIds, ...(await geoFor()) };
    await db('visitors').insert(visitor);
    entry = true;
  } else {
    const returning = visitor.last_seen_at && (Date.now() - new Date(visitor.last_seen_at).getTime()) > 30 * 60000;
    // A new visit, or the same visitor arriving again from an ad or tagged link: update the source. A page-to-page click inside the site keeps it.
    const reentry = returning || (!src.internal && src.source !== 'direct' && (src.source !== visitor.source || src.campaign !== visitor.utm_campaign || (src.term || null) !== (visitor.utm_term || null)));
    await db('visitors').where({ id: visitor.id }).update({ current_url: url?.slice(0, 1000) || visitor.current_url, current_title: title?.slice(0, 300) || visitor.current_title,
      page_views: visitor.page_views + 1, visits: visitor.visits + (returning ? 1 : 0), last_seen_at: now(), ip: ip || visitor.ip, ...fbIds,
      ...(ip && (ip !== visitor.ip || !visitor.country) ? await geoFor() : {}),
      ...(reentry ? (src.internal ? {} : { ...landing, referrer: referrer?.slice(0, 1000) || null }) : {}) });
    entry = reentry;
    if (reentry && src.internal) Object.assign(landing, { source: visitor.source || 'direct', source_detail: visitor.source_detail, utm_campaign: visitor.utm_campaign, utm_term: visitor.utm_term });
  }
  if (entry && !bot) await db('visits').insert({ id: uuid(), org_id: website.org_id, website_id: website.id, visitor_id: visitor.id, ...landing, referrer: (src.internal ? visitor.referrer : referrer?.slice(0, 1000)) || null, created_at: now() });
  if (name || email) await updateVisitorIdentity(visitor, { name, email });
  const fresh = await db('visitors').where({ id: visitor.id }).first();
  if (!bot) bus.emit('visitor.page', { visitor: fresh, entry, url }); // hot lead alerts (services/salesauto.js)
  return { visitor: fresh, token: newToken || token };
}

/** Phone / WhatsApp number in a consistent form: optional leading +, digits only ("+94 77-123 4567" → "+94771234567"). */
export const normalizePhone = (p) => { const s = String(p || '').trim(); const d = s.replace(/\D/g, ''); return d.length >= 7 && d.length <= 15 ? (s.startsWith('+') ? '+' : '') + d : null; };

/** Customer identification: links the visitor to a CRM contact (per org) by email, or by phone when there is no email. */
export async function updateVisitorIdentity(visitor, { name, email, phone, external_id, attributes }) {
  email = email ? String(email).trim().toLowerCase().slice(0, 255) : null;
  phone = phone ? normalizePhone(phone) : null;
  let contactId = visitor.contact_id ?? null; // a brand-new visitor has no contact yet
  if (email || phone) {
    let contact = email ? await db('contacts').where({ org_id: visitor.org_id, email }).first() : await db('contacts').where({ org_id: visitor.org_id, phone }).whereNull('email').first();
    if (!contact) {
      contact = { id: uuid(), org_id: visitor.org_id, website_id: visitor.website_id, email, name: name || null, phone: phone || null, external_id: external_id || null, attributes: toJson(attributes || {}), tags: toJson([]), created_at: now(),
        stage: 'new', ...(visitor.source && visitor.source !== 'bot' ? { source: visitor.source, source_detail: visitor.source_detail || null, utm_campaign: visitor.utm_campaign || null, utm_term: visitor.utm_term || null } : {}) }; // the lead remembers which traffic source brought them
      await db('contacts').insert(contact);
      bus.emit('contact.created', { orgId: visitor.org_id, contact });
    } else {
      const patch = {};
      if (name && !contact.name) patch.name = name;
      if (phone && !contact.phone) patch.phone = phone;
      if (!contact.source && visitor.source && visitor.source !== 'bot') Object.assign(patch, { source: visitor.source, source_detail: visitor.source_detail || null, utm_campaign: visitor.utm_campaign || null, utm_term: visitor.utm_term || null });
      if (Object.keys(patch).length) await db('contacts').where({ id: contact.id }).update(patch);
    }
    contactId = contact.id;
  }
  await db('visitors').where({ id: visitor.id }).update({ name: name || visitor.name, email: email || visitor.email, phone: phone || visitor.phone || null, contact_id: contactId });
  if (contactId) await db('conversations').where({ visitor_id: visitor.id }).whereNull('contact_id').update({ contact_id: contactId });
  const fresh = await db('visitors').where({ id: visitor.id }).first();
  if (contactId && !visitor.contact_id && fresh.source !== 'bot') bus.emit('visitor.lead', { visitor: fresh, contactId }); // a website visitor became a lead: Meta Conversions API
  return fresh;
}

// ------------------------------------------------------------------ conversations

export const publicMessage = (m) => ({ id: m.id, conversation_id: m.conversation_id, sender_type: m.sender_type, sender_id: m.sender_id, sender_name: m.sender_name || null, body: m.body,
  attachments: fromJson(m.attachments, []), is_internal_note: !!m.is_internal_note, created_at: m.created_at });

async function chooseAgent(orgId, departmentId) {
  const online = presence.onlineAgentIds(orgId);
  if (!online.length) return null;
  let q = db('memberships').where({ org_id: orgId, status: 'active', availability: 'online' }).whereIn('user_id', online);
  if (departmentId) q = q.andWhere((x) => x.where({ department_id: departmentId }).orWhereIn('role', ['owner', 'admin']));
  const candidates = await q;
  if (!candidates.length) return null;
  const loads = await db('conversations').where({ org_id: orgId, status: 'open' }).whereIn('assigned_user_id', candidates.map((c) => c.user_id))
    .groupBy('assigned_user_id').select('assigned_user_id').count({ c: '*' });
  const load = Object.fromEntries(loads.map((l) => [l.assigned_user_id, Number(l.c)]));
  const avail = candidates.filter((c) => (load[c.user_id] || 0) < (c.max_concurrent_chats || 5));
  avail.sort((a, b) => (load[a.user_id] || 0) - (load[b.user_id] || 0));
  return avail[0]?.user_id || null;
}

async function openConversation(website, visitor, channel) {
  const existing = await db('conversations').where({ visitor_id: visitor.id, website_id: website.id }).whereIn('status', ['open', 'pending']).orderBy('created_at', 'desc').first();
  if (existing) return { conversation: existing, created: false };
  const ent = await getEntitlements(website.org_id);
  await consume(website.org_id, 'conversations', 1, { ent }); // monthly conversation quota
  const agentsOnline = presence.onlineAgentIds(website.org_id).length > 0;
  const conv = {
    id: uuid(), org_id: website.org_id, website_id: website.id, visitor_id: visitor.id, contact_id: visitor.contact_id, department_id: website.department_id,
    assigned_user_id: await chooseAgent(website.org_id, website.department_id), status: 'open', channel: agentsOnline ? channel : 'offline_form',
    bot_active: !agentsOnline && hasFeature(ent, 'ai_chatbot'), tags: toJson([]), last_message_at: now(), created_at: now(), source: visitor.source || null,
  };
  await db('conversations').insert(conv);
  return { conversation: conv, created: true };
}

async function guardVisitorMessage(website, visitor, body) {
  if (visitor.banned) throw forbidden('You cannot send messages.');
  const perMin = await getSetting('visitor_message_rate_per_minute');
  if (!(await hit(`vmsg:${visitor.id}`, perMin)).ok) throw tooMany('You are sending messages too quickly.');
  const orgRate = await hit(`omsg:${website.org_id}`, 3000); // org-wide flood protection
  if (!orgRate.ok) throw tooMany('Message rate limit reached for this website.');
  if ((body.match(/https?:\/\//gi) || []).length > 3) throw badRequest('Message looks like spam.');
  const last = await db('messages as m').join('conversations as c', 'c.id', 'm.conversation_id').where({ 'c.visitor_id': visitor.id, 'm.sender_type': 'visitor' })
    .orderBy('m.created_at', 'desc').limit(3).select('m.body');
  if (last.length === 3 && last.every((m) => m.body === body)) throw badRequest('Duplicate message blocked.');
}

const TYPED_EMAIL = /[a-z0-9._%+-]+@(?:[a-z0-9-]+\.)+[a-z]{2,24}/gi;
/** The email address a visitor typed in a chat message; null when there is none, or several (not clear which is theirs). */
export function typedEmail(text) {
  const found = [...new Set((String(text || '').match(TYPED_EMAIL) || []).map((e) => e.toLowerCase().replace(/^[.]+/, '')))];
  return found.length === 1 && found[0].length <= 254 ? found[0] : null;
}
/** Saves an email typed in the chat when the visitor gave none before, on the contact they already have (e.g. made from their phone number). */
async function saveTypedEmail(visitor, body) {
  const email = visitor.email ? null : typedEmail(body);
  if (!email) return visitor;
  // Not the business's own address (a visitor quoting it), nor an address that is already someone else's contact:
  // the chat would be filed under that person, and Lead autopilot could email them.
  const domain = email.split('@')[1];
  const own = new Set();
  for (const w of await db('websites').where({ org_id: visitor.org_id }).select('url')) { try { own.add(new URL(w.url).hostname.replace(/^www\./, '').toLowerCase()); } catch { /* no url */ } }
  for (const m of await db('integrations').where({ org_id: visitor.org_id, type: 'email_inbox' }).select('config')) { const d = String(fromJson(m.config, {}).email || '').toLowerCase().split('@')[1]; if (d) own.add(d); }
  if ([...own].some((d) => domain === d || domain.endsWith(`.${d}`))) return visitor;
  const taken = await db('contacts').where({ org_id: visitor.org_id }).whereRaw('lower(email) = ?', [email]).first('id');
  if (taken && taken.id !== visitor.contact_id) return visitor;
  if (visitor.contact_id && !await db('contacts').where({ org_id: visitor.org_id, email }).first('id')) {
    await db('contacts').where({ id: visitor.contact_id, org_id: visitor.org_id }).where((w) => w.whereNull('email').orWhere('email', '')).update({ email });
  }
  return updateVisitorIdentity(visitor, { email });
}

/** Visitor → business. Routes by the website identifier to the owning organisation only. */
export async function visitorMessage(website, visitor, { body, attachments, email, name }) {
  body = String(body || '').trim().slice(0, 5000);
  if (!body && !attachments?.length) throw badRequest('Message is empty');
  if (visitor.website_id !== website.id) throw forbidden();
  const ent = await getEntitlements(website.org_id);
  if (ent.restricted) throw forbidden('Chat is temporarily unavailable.');
  await guardVisitorMessage(website, visitor, body);
  const summary = body || (attachments || []).map((a) => `📎 ${a.name}`).join(', '); // photo-only messages still get a subject and a preview
  if (email || name) visitor = await updateVisitorIdentity(visitor, { email, name });
  visitor = await saveTypedEmail(visitor, body).catch((e) => { console.error('[typed email]', e.message); return visitor; });

  const { conversation, created } = await openConversation(website, visitor, 'widget');
  const msg = { id: uuid(), org_id: website.org_id, conversation_id: conversation.id, sender_type: 'visitor', sender_id: visitor.id, body, attachments: toJson(attachments || []), created_at: now() };
  await db('messages').insert(msg);
  await db('conversations').where({ id: conversation.id }).update({ last_message_at: now(), status: conversation.status === 'pending' ? 'open' : conversation.status, subject: conversation.subject || summary.slice(0, 120) });
  const conv = await db('conversations').where({ id: conversation.id }).first();
  if (created) {
    bus.emit('conversation.created', { orgId: website.org_id, conversation: conv });
    await runAutomations(website.org_id, 'conversation.created', { conversation: conv, message: msg, visitor, website });
    if (conv.channel === 'offline_form') {
      await notifyOrgAdmins(website.org_id, 'offline_message', { title: `New offline message on ${website.name}`, body: `${visitor.name || visitor.email || 'A visitor'} wrote: "${summary.slice(0, 300)}"`, action_url: `/app#/inbox/${conv.id}`, action_label: 'Reply' });
    }
  }
  bus.emit('message.created', { orgId: website.org_id, conversation: conv, message: publicMessage(msg) });
  if (created) await sendWelcomeWithWhatsApp(conv, website, visitor).catch((e) => console.error('[welcome]', e.message));
  await sendAutoReply(conv, website, visitor, body).catch((e) => console.error('[auto reply]', e.message));
  sendVisitorPush({ conversation: conv, message: msg, visitor, website }).catch((e) => console.error('[webpush] delivery failed:', e.message));
  await runAutomations(website.org_id, 'message.received', { conversation: conv, message: msg, visitor, website });

  // AI bot answers when no human is handling the conversation.
  const fresh = await db('conversations').where({ id: conv.id }).first();
  if (fresh.bot_active && !fresh.assigned_user_id) {
    const history = await db('messages').where({ conversation_id: conv.id, is_internal_note: false }).orderBy('created_at').select('sender_type', 'body');
    const business = await db('businesses').where({ id: website.business_id }).first();
    const r = await botReply({ orgId: website.org_id, websiteId: website.id, question: body, history, businessName: business?.name }).catch(() => null);
    if (r) {
      await postMessage(fresh, { sender_type: 'bot', body: r.reply });
      if (r.handoff) await db('conversations').where({ id: conv.id }).update({ bot_active: false });
    }
  }
  return { conversation: fresh, message: publicMessage(msg) };
}

// ------------------------------------------------------------------ welcome message + WhatsApp hotline

/** wa.me link for a phone number; local numbers (0XXXXXXXXX) get the default country code. */
export function whatsappLink(number, text) {
  let d = String(number || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = config.whatsapp.countryCode + d.slice(1);
  if (d.length < 8 || d.length > 15) return null;
  return `https://wa.me/${d}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
}

/** Fill {name} and {website} in the welcome text. */
export const welcomeText = (template, { name, website }) => String(template || DEFAULT_WIDGET.whatsapp_message)
  .replace(/\{name\}/g, name || 'there').replace(/\{website\}/g, website || 'our website');

/** Right after a conversation's first visitor message: greet them by name and give the WhatsApp hotline. */
async function sendWelcomeWithWhatsApp(conv, website, visitor) {
  const cfg = { ...DEFAULT_WIDGET, ...fromJson(website.widget_config, {}) };
  if (!cfg.whatsapp_fallback || conv.mailbox_id) return;
  const name = String(visitor?.name || '').trim();
  const link = whatsappLink(cfg.whatsapp_number, `Hi ${website.name}! I came from your website chat.${name ? ` My name is ${name}.` : ''}`);
  const text = welcomeText(cfg.whatsapp_message, { name, website: website.name });
  await postMessage(conv, { sender_type: 'bot', sender_name: cfg.agent_name || 'Support team', body: link ? `${text}\n${link}` : text });
}

/** Internal helper: append a message from agent/bot/system and broadcast it. */
export async function postMessage(conv, { sender_type, sender_id = null, sender_name = null, body, attachments, is_internal_note = false, via }) {
  const msg = { id: uuid(), org_id: conv.org_id, conversation_id: conv.id, sender_type, sender_id, sender_name: sender_name ? String(sender_name).slice(0, 100) : null, body, attachments: toJson(attachments || []), is_internal_note, created_at: now() };
  await db('messages').insert(msg);
  const patch = { last_message_at: now() };
  if (sender_type === 'agent' && !conv.first_response_at && !is_internal_note) patch.first_response_at = now();
  await db('conversations').where({ id: conv.id }).update(patch);
  const updated = await db('conversations').where({ id: conv.id }).first();
  bus.emit('message.created', { orgId: conv.org_id, conversation: updated, message: publicMessage(msg), via });
  return publicMessage(msg);
}

/** Visibility rule for the shared team inbox. */
export function conversationScope(q, orgId, member) {
  q.where('c.org_id', orgId);
  if (member.role === 'agent' && member.department_id) {
    q.andWhere((x) => x.whereNull('c.department_id').orWhere('c.department_id', member.department_id).orWhere('c.assigned_user_id', member.user_id));
  }
  return q;
}

export async function getConversationFor(orgId, member, conversationId) {
  const conv = await conversationScope(db('conversations as c'), orgId, member).where('c.id', conversationId).select('c.*').first();
  if (!conv) throw notFound('Conversation not found');
  return conv;
}

export async function agentMessage(orgId, member, user, conversationId, { body, is_internal_note, attachments }) {
  const ent = await getEntitlements(orgId);
  if (ent.restricted) throw forbidden('Workspace is restricted. Update billing to continue replying.');
  const conv = await getConversationFor(orgId, member, conversationId);
  body = String(body || '').trim().slice(0, 10000);
  if (!body && !attachments?.length) throw badRequest('Message is empty');
  if (!conv.assigned_user_id && !is_internal_note) await db('conversations').where({ id: conv.id }).update({ assigned_user_id: user.id, bot_active: false });
  if (conv.status === 'closed') await db('conversations').where({ id: conv.id }).update({ status: 'open', closed_at: null });
  return postMessage({ ...conv, assigned_user_id: conv.assigned_user_id || user.id }, { sender_type: 'agent', sender_id: user.id, body, attachments, is_internal_note: !!is_internal_note });
}

export async function updateConversation(orgId, member, user, conversationId, patch) {
  const conv = await getConversationFor(orgId, member, conversationId);
  const upd = {};
  if (patch.status && ['open', 'pending', 'closed'].includes(patch.status)) { upd.status = patch.status; upd.closed_at = patch.status === 'closed' ? now() : null; }
  if (patch.assigned_user_id !== undefined) {
    if (patch.assigned_user_id && patch.assigned_user_id !== user.id && conv.assigned_user_id && conv.assigned_user_id !== patch.assigned_user_id) {
      if (!['owner', 'admin', 'manager'].includes(member.role)) throw forbidden('Only managers can reassign conversations.');
    }
    if (patch.assigned_user_id && !(await db('memberships').where({ org_id: orgId, user_id: patch.assigned_user_id }).first())) throw badRequest('Assignee is not a team member');
    upd.assigned_user_id = patch.assigned_user_id; upd.bot_active = false;
  }
  if (patch.department_id !== undefined) upd.department_id = patch.department_id;
  if (patch.tags) upd.tags = toJson(patch.tags.slice(0, 20));
  if (Object.keys(upd).length) await db('conversations').where({ id: conv.id }).update({ ...upd, updated_at: now() });
  const updated = await db('conversations').where({ id: conv.id }).first();
  bus.emit('conversation.updated', { orgId, conversation: updated });
  if (upd.status === 'closed') await postMessage(updated, { sender_type: 'system', body: 'Conversation closed' });
  // Someone else handed this chat to an agent → that agent gets a 🔔 notification (with sound on their dashboard).
  if (upd.assigned_user_id && upd.assigned_user_id !== user.id && upd.assigned_user_id !== conv.assigned_user_id) {
    const v = conv.visitor_id ? await db('visitors').where({ id: conv.visitor_id }).select('name', 'email').first() : null;
    notifyUser(upd.assigned_user_id, orgId, 'chat_assigned', { title: `${user.name} assigned a chat to you`,
      body: `${v?.name || v?.email || 'A visitor'}${conv.subject ? `: ${conv.subject}` : ''}`.slice(0, 200), action_url: `/app#/${conv.channel === 'email' ? 'email' : 'inbox'}/${conv.id}`, quiet: conv.channel === 'email' }, null, { email: false })
      .catch((e) => console.error('[notify]', e.message));
  }
  return updated;
}

/** Chat takeover (supervisor assigns the conversation to themselves). Plan feature gated. */
export async function takeover(orgId, member, user, conversationId) {
  const ent = await getEntitlements(orgId);
  if (!ent.features.has('chat_takeover')) throw forbidden('Chat takeover is not included in your plan.');
  if (!['owner', 'admin', 'manager'].includes(member.role)) throw forbidden('Only managers can take over chats.');
  const conv = await getConversationFor(orgId, member, conversationId);
  await db('conversations').where({ id: conv.id }).update({ assigned_user_id: user.id, bot_active: false });
  await postMessage(conv, { sender_type: 'system', body: `${user.name} joined the conversation`, is_internal_note: false });
  const updated = await db('conversations').where({ id: conv.id }).first();
  bus.emit('conversation.updated', { orgId, conversation: updated });
  return updated;
}

export async function rateConversation(visitor, conversationId, rating) {
  const conv = await db('conversations').where({ id: conversationId, visitor_id: visitor.id }).first();
  if (!conv) throw notFound();
  await db('conversations').where({ id: conv.id }).update({ rating: Math.max(1, Math.min(5, Number(rating) || 0)) });
}

export async function visitorHistory(visitor) {
  const conv = await db('conversations').where({ visitor_id: visitor.id }).orderBy('created_at', 'desc').first();
  if (!conv) return { conversation: null, messages: [] };
  const msgs = await db('messages').where({ conversation_id: conv.id, is_internal_note: false }).orderBy('created_at').limit(200);
  return { conversation: { id: conv.id, status: conv.status }, messages: await withAuthors(msgs.map(publicMessage)) };
}

/** Visitors see who answered them: the agent's first name (and photo for dashboard agents). */
const firstName = (n) => String(n || '').trim().split(/\s+/)[0] || null;
export async function withAuthors(messages) {
  const ids = [...new Set(messages.filter((m) => m.sender_type === 'agent' && m.sender_id).map((m) => m.sender_id))];
  const users = ids.length ? Object.fromEntries((await db('users').whereIn('id', ids).select('id', 'name', 'avatar_url')).map((u) => [u.id, u])) : {};
  return messages.map((m) => {
    if (m.sender_type !== 'agent') return m;
    const u = m.sender_id && users[m.sender_id];
    const name = firstName(u ? u.name : m.sender_name);
    return { ...m, author: name ? { name, avatar_url: u?.avatar_url || null } : null };
  });
}
