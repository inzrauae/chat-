import { db, fromJson, toJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { badRequest } from '../lib/errors.js';
import { config } from '../config.js';
import { bus } from '../lib/bus.js';
import { STAGES, stagePatch } from './crm.js';
import { notifyOrgAdmins, notifyUser } from './notifications.js';
import { publicMessage } from './chat.js';
import { numberForOrg, graph, friendly } from './whatsapp.js';
import { createTemplate } from './wacampaigns.js';
import { alertGroups } from './telegram.js';

/**
 * Sales pipeline automation.
 * - Agents mark a chat Interested / Quotation sent / Won / Lost from the chat screen; the pipeline updates live.
 * - Rules (each can be turned off per workspace in the Sales pipeline page):
 *   interest_words  a "new" lead asking about price ("how much", "price", "මිල", "gana"…) → Interested
 *   quote_files     an agent sends a file named like a quotation ("Quotation-123.pdf") → Quotation sent
 *   slip_alert      a customer with a quotation sends a photo / PDF or says "paid" → the owner is told to check for the advance payment
 *   lost_days       Interested / Quotation sent with no customer reply for N days → Lost (and back to Interested if they reply later)
 *   hot_alerts      a lead comes back to the website, or a visitor opens the pricing page again and again → alert (app + Telegram groups)
 */
export const RULE_DEFAULTS = { interest_words: true, quote_files: true, slip_alert: true, lost_days: 7, hot_alerts: true,
  // 📱 lead alerts on the owner's own WhatsApp, sent from one of the workspace's connected numbers
  wa_phone: '', wa_integration_id: '', wa_template: '', wa_template_language: 'en', wa_last_error: null, wa_last_sent_at: null };
const STAGE_LABEL = { new: 'New lead', interested: 'Interested', quotation: 'Quotation sent', won: 'Won', lost: 'Lost' };

export async function getRules(orgId) {
  const org = await db('organizations').where({ id: orgId }).select('settings').first();
  return { ...RULE_DEFAULTS, ...(fromJson(org?.settings, {}).sales_auto || {}) };
}
export async function saveRules(orgId, rules) {
  const org = await db('organizations').where({ id: orgId }).select('settings').first();
  const settings = fromJson(org?.settings, {});
  settings.sales_auto = { ...RULE_DEFAULTS, ...(settings.sales_auto || {}), ...rules };
  await db('organizations').where({ id: orgId }).update({ settings: toJson(settings) });
  return settings.sales_auto;
}

/** A note in the chat that only the team sees ("📊 Marked as Interested by Nimal"). Doesn't move the chat to the top of the list. */
async function note(conv, body) {
  if (!conv) return;
  const msg = { id: uuid(), org_id: conv.org_id, conversation_id: conv.id, sender_type: 'system', body, attachments: toJson([]), is_internal_note: true, created_at: now() };
  await db('messages').insert(msg);
  bus.emit('message.created', { orgId: conv.org_id, conversation: conv, message: publicMessage(msg) });
}

/** The chat's CRM contact; made from the visitor (name / phone / email) when the chat has none yet. */
async function contactFor(conv) {
  if (conv.contact_id) { const c = await db('contacts').where({ id: conv.contact_id, org_id: conv.org_id }).first(); if (c) return c; }
  const v = conv.visitor_id ? await db('visitors').where({ id: conv.visitor_id, org_id: conv.org_id }).first() : null;
  if (v?.contact_id) {
    const c = await db('contacts').where({ id: v.contact_id, org_id: conv.org_id }).first();
    if (c) { await db('conversations').where({ id: conv.id }).update({ contact_id: c.id }); return c; }
  }
  const contact = { id: uuid(), org_id: conv.org_id, website_id: conv.website_id, name: v?.name || null, email: v?.email || null, phone: v?.phone || null,
    attributes: toJson({}), tags: toJson([]), created_at: now(), stage: 'new',
    ...(v?.source && v.source !== 'bot' ? { source: v.source, source_detail: v.source_detail || null, utm_campaign: v.utm_campaign || null, utm_term: v.utm_term || null } : {}) };
  await db('contacts').insert(contact);
  await db('conversations').where({ id: conv.id }).update({ contact_id: contact.id });
  if (v) await db('visitors').where({ id: v.id }).update({ contact_id: contact.id });
  bus.emit('contact.created', { orgId: conv.org_id, contact });
  return contact;
}

async function move(contact, conv, { stage, deal_value, owner_user_id }, reason, noteText) {
  const upd = stagePatch(contact, { stage, deal_value, owner_user_id }, reason);
  if (!Object.keys(upd).length) return contact;
  await db('contacts').where({ id: contact.id, org_id: contact.org_id }).update({ ...upd, updated_at: now() });
  const fresh = { ...contact, ...upd };
  if (upd.stage) await note(conv, noteText);
  if (upd.stage || (upd.deal_value !== undefined && upd.deal_value !== Number(contact.deal_value ?? NaN))) { // a new amount shows on open screens too
    bus.emit('contact.stage', { orgId: contact.org_id, contact: { id: contact.id, stage: fresh.stage, deal_value: fresh.deal_value ?? null }, conversationId: conv?.id || null });
  }
  return fresh;
}

const money = (v) => (v ? ` · Rs ${Number(v).toLocaleString('en-US')}` : '');

/**
 * "/won 95000", "/quote 120k", "/interested", "/lost", "/new" (also "/paid", "/quotation", "/int").
 * Returns { stage, amount, ref } or null; ref is a chat number written as #12 (Telegram).
 */
const STAGE_CMDS = { new: 'new', interested: 'interested', int: 'interested', quote: 'quotation', quotation: 'quotation', won: 'won', paid: 'won', lost: 'lost' };
export function parseStageCommand(text) {
  const m = String(text || '').trim().match(/^\/([a-z]+)(?:@\w+)?(?:\s+#(\d{1,6}))?(?:\s+(?:rs\.?\s*)?([\d.,]+)\s*([km])?)?\s*$/i);
  if (!m || !STAGE_CMDS[m[1].toLowerCase()]) return null;
  let amount = m[3] ? Number(m[3].replace(/,/g, '')) : null;
  if (amount !== null && m[4]) amount *= m[4].toLowerCase() === 'k' ? 1000 : 1000000;
  return { stage: STAGE_CMDS[m[1].toLowerCase()], amount: Number.isFinite(amount) ? Math.round(amount) : null, ref: m[2] ? Number(m[2]) : null };
}
export const stageLabel = (k) => STAGE_LABEL[k] || k;

/** Agent marks the chat's customer: Interested, Quotation sent, Won or Lost (with an optional amount). `user.id` is null for Telegram. */
export async function markFromChat(conv, user, { stage, deal_value }) {
  if (!STAGES.includes(stage)) throw badRequest('Unknown stage');
  const contact = await contactFor(conv);
  const fresh = await move(contact, conv, { stage, deal_value, owner_user_id: contact.owner_user_id || !user.id ? undefined : user.id }, 'manual',
    `📊 ${user.name} marked this customer as ${STAGE_LABEL[stage]}${money(deal_value)}`);
  return { contact_id: fresh.id, stage: fresh.stage, deal_value: fresh.deal_value === null || fresh.deal_value === undefined ? null : Number(fresh.deal_value) };
}

// ------------------------------------------------------------------ automatic rules

const INTEREST = /\b(price|prices|pricing|how much|cost|rate|rates|quotation|quote|package|packages|demo|interested|buy|purchase|gana|ganan|ganana|keeyada|kiyada|kiyadha|mila|milak)\b|මිල|ගාන|ගණන|කීයද|කියද|කොච්චර|விலை/i;
const PAID = /\b(paid|payment|advance|deposit|slip|transferred|transfer|bank|receipt|gewwa|geuwa|gewa|dammaa?)\b|ගෙව්ව|ගෙවූ|රිසිට්|ස්ලිප්/i;
const QUOTE_FILE = /quot|estimate|proforma|kotation|මිල ගණන/i;
const sentFile = (m) => (m.attachments || []).length > 0 || /^(📷 Photo|📄 Document)|\n\n(📷 Photo|📄 Document)/.test(m.body || '');

const digits = (p) => String(p || '').replace(/\D/g, '');

/**
 * 📱 A lead alert on the owner's own WhatsApp. Plain text works when their phone wrote to the business number in the last 24 hours;
 * otherwise WhatsApp only allows an approved template ("lead_alert": "Sales update: {{1}}"). Returns { ok, error }.
 */
export async function sendWaAlert(orgId, text, rules) {
  rules ||= await getRules(orgId);
  const to = digits(rules.wa_phone);
  if (!to || !rules.wa_integration_id) return { ok: false, error: 'Add your WhatsApp number and choose which business number sends the alerts.' };
  const n = await numberForOrg(orgId, rules.wa_integration_id);
  if (!n || !n.token) return { ok: false, error: 'That business WhatsApp number is not connected any more.' };
  const url = `/${n.config.phone_number_id}/messages`;
  const body = String(text).slice(0, 900);
  let result;
  try {
    await graph(n.token, 'POST', url, { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body, preview_url: false } });
    result = { ok: true };
  } catch (e) {
    if (rules.wa_template && (e.code === 131047 || /re-engagement|24 hours/i.test(e.message))) {
      try {
        await graph(n.token, 'POST', url, { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template',
          template: { name: rules.wa_template, language: { code: rules.wa_template_language || 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: body.replace(/\s*\n+\s*/g, ' ').slice(0, 900) }] }] } });
        result = { ok: true };
      } catch (e2) { result = { ok: false, error: friendly(e2) }; }
    } else result = { ok: false, error: e.code === 131047 ? 'WhatsApp only allows free messages within 24 hours of your last message to the business number. Create the alert template below (one click) so alerts always arrive.' : friendly(e) };
  }
  await saveRules(orgId, result.ok ? { wa_last_error: null, wa_last_sent_at: now() } : { wa_last_error: result.error });
  return result;
}

/** Makes the "lead_alert" template at Meta for the alert number (approval takes minutes to a day). */
export async function createAlertTemplate(orgId, actor) {
  const rules = await getRules(orgId);
  if (!rules.wa_integration_id) throw badRequest('First choose which business number sends the alerts.');
  const r = await createTemplate(orgId, { integration_id: rules.wa_integration_id, name: 'lead_alert', language: 'en', category: 'UTILITY',
    body: 'Sales update: {{1}}', examples: ['Nimal (+94 77 123 4567) asked about the price of the POS system. Open the inbox to reply.'] }, actor);
  await saveRules(orgId, { wa_template: 'lead_alert', wa_template_language: 'en' });
  return r;
}

const appLink = (path) => `${config.appUrl}${path}`;

/** Who hears about this lead: its owner, else the chat's agent, else the admins; and the WhatsApp alert number, if set. */
async function tell(contact, conv, payload, key) {
  const userId = contact.owner_user_id || conv?.assigned_user_id;
  const sent = userId ? await notifyUser(userId, contact.org_id, 'lead_update', payload, key, { email: false })
    : await notifyOrgAdmins(contact.org_id, 'lead_update', payload, key, { email: false });
  if (sent) sendWaAlert(contact.org_id, `${payload.title}\n${payload.body}${payload.action_url ? `\n${appLink(payload.action_url)}` : ''}`).catch((e) => console.error('[sales] wa alert', e.message));
  return sent;
}

async function onMessage({ conversation: conv, message: m }) {
  if (!conv?.org_id || m.is_internal_note || !['visitor', 'agent'].includes(m.sender_type)) return;
  const contactId = conv.contact_id || (await db('conversations').where({ id: conv.id }).first('contact_id'))?.contact_id;
  if (!contactId) return; // anonymous website visitor: nothing to put in the pipeline yet
  const contact = await db('contacts').where({ id: contactId, org_id: conv.org_id }).first();
  if (!contact) return;
  const stage = contact.stage || 'new';
  const rules = await getRules(conv.org_id);
  if (rules.wa_phone && digits(contact.phone) === digits(rules.wa_phone)) return; // the owner's own phone (lead alerts) is not a lead
  const who = contact.name || contact.phone || contact.email || 'A customer';
  const link = { action_url: `/app#/inbox/${conv.id}`, action_label: 'Open chat' };

  if (m.sender_type === 'visitor') {
    // Came back after being moved to Lost automatically → Interested again.
    if (stage === 'lost' && contact.stage_reason === 'auto_no_reply') {
      await move(contact, conv, { stage: 'interested' }, 'auto_replied', '📊 The customer replied again, so they moved back to Interested (automatic)');
      return tell(contact, conv, { title: `🔁 ${who} is back`, body: `${who} replied after being marked Lost. They are Interested again in the sales pipeline.`, ...link }, `back:${contact.id}:${m.id}`);
    }
    if (stage === 'new' && rules.interest_words && INTEREST.test(m.body || '')) {
      await move(contact, conv, { stage: 'interested' }, 'auto_interest', '📊 Marked as Interested automatically (the customer asked about price or details)');
      return tell(contact, conv, { title: `🔥 New interested lead: ${who}`, body: `${who} asked: "${String(m.body).slice(0, 120)}"`, ...link }, `int:${contact.id}`);
    }
    if (stage === 'quotation' && rules.slip_alert && (sentFile(m) || PAID.test(m.body || ''))) {
      return tell(contact, conv, { title: `💰 ${who} may have paid`, body: `${who} sent ${sentFile(m) ? 'a photo or file' : `"${String(m.body).slice(0, 100)}"`} after the quotation. If it is the advance payment, open the chat and mark them Won.`, ...link },
        `slip:${contact.id}:${new Date().toISOString().slice(0, 10)}`);
    }
  } else if (m.sender_type === 'agent' && ['new', 'interested'].includes(stage) && rules.quote_files) {
    const file = (m.attachments || []).find((a) => QUOTE_FILE.test(a.name || ''));
    if (file) await move(contact, conv, { stage: 'quotation' }, 'auto_quote_file', `📊 Marked as Quotation sent automatically (${file.name} was sent)`);
  }
}

// ------------------------------------------------------------------ hot lead alerts
/** Pages that show buying interest. */
const BUY_PAGE = /pric|plan|package|buy|checkout|cart|quot|order|payment|demo|contact|මිල/i;
const SRC_NAME = { organic: 'Google search', ai: 'an AI assistant', meta_ads: 'a Facebook / Instagram ad', google_ads: 'a Google ad', social: 'social media', other_ads: 'an ad', email: 'an email', referral: 'another website', direct: 'a direct visit' };
const pathOf = (u) => { try { const x = new URL(u); return decodeURIComponent(x.pathname) || '/'; } catch { return ''; } };
const htmlEsc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ordinal = (n) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th')}`;
/** Alerts are sent at most once per lead (or visitor) per half day: the key includes the date and AM / PM. */
const halfDay = () => { const d = new Date(Date.now() + 330 * 60000); return `${d.toISOString().slice(0, 10)}${d.getUTCHours() < 12 ? 'a' : 'p'}`; };

/**
 * Each page a real visitor opens. Alerts:
 *  - a lead (known contact, not yet Won) starts a new visit to the website → "Nimal is back on possystem.lk/pricing";
 *  - an unknown visitor on their 3rd+ visit opens a pricing / plans / contact page, or starts a 5th+ visit → "hot visitor".
 */
export async function onVisitorPage({ visitor: v, entry, url }) {
  if (!v?.org_id) return false;
  const rules = await getRules(v.org_id);
  if (!rules.hot_alerts) return false;
  const site = await db('websites').where({ id: v.website_id }).first('name', 'url');
  const siteName = site?.name || 'your website';
  const page = pathOf(url || v.current_url); const buying = BUY_PAGE.test(page);
  const from = v.source && SRC_NAME[v.source] ? `${SRC_NAME[v.source]}${v.utm_term ? ` ("${v.utm_term}")` : v.source === 'ai' && v.source_detail ? ` (${v.source_detail})` : ''}` : null;
  const where = [v.city, v.country && v.country !== '--' ? v.country : null].filter(Boolean).join(', ');
  let payload; let key; let contact = null;
  if (v.contact_id) {
    if (!entry || (v.visits || 1) < 2) return false; // a new visit by someone who was here before
    contact = await db('contacts').where({ id: v.contact_id, org_id: v.org_id }).first();
    if (!contact || contact.stage === 'won') return false;
    if (rules.wa_phone && digits(contact.phone) === digits(rules.wa_phone)) return false; // the owner's own phone
    const who = contact.name || contact.phone || contact.email || 'A lead';
    const deal = contact.deal_value ? ` · Rs ${Number(contact.deal_value).toLocaleString('en-US')}` : '';
    payload = { title: `🔥 ${who} is back on ${siteName}`, body: `${STAGE_LABEL[contact.stage || 'new']}${deal}. Now on ${page || 'the website'}${from ? `, came from ${from}` : ''}. Say hello while they are there.`,
      action_url: `/app#/contacts/${contact.id}`, action_label: 'Open customer' };
    key = `hot:${contact.id}:${halfDay()}`;
  } else {
    const n = v.visits || 1;
    if (!((n >= 3 && buying) || (entry && n >= 5))) return false;
    payload = { title: `👀 Hot visitor on ${siteName}`, body: `${ordinal(n)} visit, now on ${page || 'the website'}${where ? ` (${where})` : ''}${from ? `, came from ${from}` : ''}. Start a chat from the Visitors page.`,
      action_url: '/app#/visitors', action_label: 'Open Visitors' };
    key = `hotv:${v.id}:${halfDay()}`;
  }
  const sent = contact ? await tell(contact, null, payload, key) : await notifyOrgAdmins(v.org_id, 'lead_update', payload, key, { email: false });
  if (!sent) return false; // already alerted in this half day
  await alertGroups(v.org_id, v.website_id, `<b>${htmlEsc(payload.title)}</b>\n${htmlEsc(payload.body)}`, { text: payload.action_label, url: appLink(payload.action_url) });
  return true;
}

/** Interested / Quotation sent leads with no customer reply for N days → Lost. One summary notification per workspace per run. */
export async function loseSilentLeads() {
  const leads = await db('contacts').whereIn('stage', ['interested', 'quotation']).select('id', 'org_id', 'name', 'phone', 'email', 'stage', 'stage_changed_at', 'created_at', 'owner_user_id', 'stage_reason', 'deal_value');
  const byOrg = new Map();
  for (const c of leads) (byOrg.get(c.org_id) || byOrg.set(c.org_id, []).get(c.org_id)).push(c);
  let lost = 0;
  for (const [orgId, list] of byOrg) {
    const { lost_days: days } = await getRules(orgId);
    if (!(days > 0)) continue;
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    const gone = [];
    for (const c of list) {
      if ((c.stage_changed_at || c.created_at) > cutoff) continue;
      const last = await db('messages as m').join('conversations as v', 'v.id', 'm.conversation_id').where({ 'v.contact_id': c.id, 'm.sender_type': 'visitor' }).max({ t: 'm.created_at' }).first();
      if (last?.t && last.t > cutoff) continue;
      const conv = await db('conversations').where({ contact_id: c.id, org_id: orgId }).orderBy('last_message_at', 'desc').first();
      await move(c, conv, { stage: 'lost' }, 'auto_no_reply', `📊 Moved to Lost automatically: no reply from the customer for ${days} days. If they reply, they come back to Interested.`);
      gone.push(c);
    }
    if (!gone.length) continue;
    lost += gone.length;
    const names = gone.slice(0, 5).map((c) => c.name || c.phone || c.email || 'Customer').join(', ') + (gone.length > 5 ? ` and ${gone.length - 5} more` : '');
    await notifyOrgAdmins(orgId, 'lead_update', { title: `${gone.length} lead${gone.length > 1 ? 's' : ''} moved to Lost`, body: `No reply for ${days} days: ${names}. They come back automatically if they reply.`, action_url: '/app#/pipeline', action_label: 'Open pipeline', quiet: true },
      `lost:${orgId}:${new Date().toISOString().slice(0, 13)}`, { email: false });
    await sendWaAlert(orgId, `${gone.length} lead${gone.length > 1 ? 's' : ''} moved to Lost (no reply for ${days} days): ${names}\n${appLink('/app#/pipeline')}`).catch(() => {});
  }
  return { lost };
}

/** Move many customers to a stage at once (ticked on the WhatsApp campaigns page). Returns how many changed. */
export async function bulkStage(orgId, ids, stage) {
  let moved = 0;
  for (let i = 0; i < ids.length; i += 500) {
    for (const c of await db('contacts').where({ org_id: orgId }).whereIn('id', ids.slice(i, i + 500))) {
      if ((c.stage || 'new') === stage) continue;
      await move(c, null, { stage }, 'manual'); moved++;
    }
  }
  return moved;
}

/** Sort New leads by what was already said in their chats (the live rules only see new messages). No notifications or chat notes. */
export async function sortOldLeads(orgId) {
  const out = { interested: 0, quotation: 0 };
  for (const c of await db('contacts').where({ org_id: orgId, stage: 'new' })) {
    const msgs = await db('messages as m').join('conversations as v', 'v.id', 'm.conversation_id').where({ 'v.contact_id': c.id, 'v.org_id': orgId, 'm.is_internal_note': false })
      .whereIn('m.sender_type', ['visitor', 'agent']).select('m.sender_type', 'm.body', 'm.attachments');
    const quoted = msgs.some((m) => m.sender_type === 'agent' && fromJson(m.attachments, []).some((a) => QUOTE_FILE.test(a.name || '')));
    const stage = quoted ? 'quotation' : msgs.some((m) => m.sender_type === 'visitor' && INTEREST.test(m.body || '')) ? 'interested' : null;
    if (!stage) continue;
    await move(c, null, { stage }, quoted ? 'auto_quote_file' : 'auto_interest'); out[stage]++;
  }
  return out;
}

let wired = false;
export function initSalesAutomation({ jobs = true } = {}) {
  if (wired) return; wired = true;
  bus.on('message.created', (e) => { onMessage(e).catch((err) => console.error('[sales]', err.message)); });
  bus.on('visitor.page', (e) => { onVisitorPage(e).catch((err) => console.error('[sales] hot', err.message)); });
  if (jobs && process.env.NODE_ENV !== 'test') {
    const tick = () => loseSilentLeads().catch((e) => console.error('[sales]', e.message));
    setTimeout(tick, 60000).unref?.(); setInterval(tick, 30 * 60000).unref?.();
  }
}
