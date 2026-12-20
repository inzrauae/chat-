import { db, fromJson, now, clock } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { bus } from '../lib/bus.js';
import { postMessage, postReplyParts, fillReply, DEFAULT_WIDGET, AUTO_REPLY_ID } from './chat.js';
import { sendPartsWithForm } from './waforms.js';
import { notifyOrgAdmins } from './notifications.js';

/**
 * Automatic WhatsApp follow-up: the customer asked, we sent the details (the automatic details reply, or a team reply with a price,
 * a file or a long explanation), and the customer has not answered for `followup_hours`. One short message, in the customer's
 * language (සිංහල / English / தமிழ்), from the website's agent name, once per customer message.
 * Only inside WhatsApp's free 24-hour window (counted from the customer's last message, kept to 23 h to be safe): outside it
 * nothing is sent, so it never costs anything. Not at night (21:00–8:00 workspace time): it waits for the morning, if still in the window.
 * Not when the chat is closed, the lead is Won / Lost, or the customer or the team wrote after the details.
 */
export const FOLLOWUP_ID = 'followup'; // sender_id of the follow-up message
/**
 * Call offer: `calloffer_minutes` (default 60) after the automatic details reply, when the customer has not written since:
 * "If you need more details we will call you, type a time that suits you". Same rules (free window, once); a short wait
 * (under an hour) is part of a chat that is going on, so it is sent at night too.
 * What the customer types back becomes a call request (a task made by CALL_REQUEST) on the "Need call" page.
 */
export const CALLOFFER_ID = 'calloffer';
export const CALL_REQUEST = 'call_request'; // tasks.created_by of a call request
const WINDOW_MS = 23 * 3600000;
const SINHALA = /[\u0D80-\u0DFF]/g; const TAMIL = /[\u0B80-\u0BFF]/g;
const DETAILS = /\b(rs\.?|lkr)\s?\d|\d{1,3},\d{3}|price|package|quotation|මිල|පැකේජ|ගාස්තු|விலை|தொகுப்பு/i;

/** A message of ours that gives details: the automatic details reply, a file, a price, or a long explanation. */
const isAutoReply = (m) => m.sender_type === 'bot' && m.sender_id === AUTO_REPLY_ID && !String(m.body || '').startsWith('Please choose your language');
const isDetails = (m) => isAutoReply(m)
  || (m.sender_type === 'agent' && (fromJson(m.attachments, []).length > 0 || String(m.body || '').length >= 120 || DETAILS.test(m.body || '')));

/** The customer's language: the language button they tapped, else the script of the details we sent, else English. */
export function chatLanguage(messages) {
  for (const m of [...messages].reverse()) {
    if (m.sender_type !== 'visitor') continue;
    const t = String(m.body || '').trim().toLowerCase();
    if (t === 'සිංහල' || t === 'sinhala') return 'si';
    if (t === 'தமிழ்' || t === 'tamil') return 'ta';
    if (t === 'english') return 'en';
  }
  const ours = messages.filter(isDetails).map((m) => m.body || '').join(' ');
  const si = (ours.match(SINHALA) || []).length; const ta = (ours.match(TAMIL) || []).length;
  if (si >= 10 && si >= ta) return 'si';
  if (ta >= 10) return 'ta';
  return 'en';
}

/** Minutes to wait before the call offer: calloffer_minutes, else the older calloffer_hours setting; 5 minutes to 20 hours. */
export const callOfferMinutes = (cfg) => Math.min(1200, Math.max(5, Number(cfg.calloffer_minutes) || (Number(cfg.calloffer_hours) || 1) * 60));
/**
 * More follow-ups after the first one: step 2 `followup2_minutes` after the first follow-up, step 3 `followup3_minutes` after step 2,
 * each only when the step before is still the last message (the customer and the team have not written since). A step is on when it has a message.
 */
const STEP = { followup: 1, followup2: 2, followup3: 3, followup4: 4 };
const extraStep = (cfg, n) => (n <= 4 && ['', '_si', '_ta'].some((l) => String(cfg[`followup${n}_message${l}`] || '').trim())
  ? { minutes: Math.min(1200, Math.max(5, Number(cfg[`followup${n}_minutes`]) || (n === 2 ? 120 : 60))) } : null);
const localHour = (date, tz) => { try { return Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: tz }).format(date)); } catch { return date.getUTCHours(); } };

export async function sendFollowUps({ at = clock.now() } = {}) {
  const nowMs = at.getTime();
  const sites = (await db('websites').where({ is_active: true }).select('id', 'org_id', 'name', 'widget_config'))
    .map((w) => ({ ...w, cfg: { ...DEFAULT_WIDGET, ...fromJson(w.widget_config, {}) } })).filter((w) => w.cfg.followup_on || w.cfg.calloffer_on);
  let sent = 0;
  for (const w of sites) {
    const hours = Math.min(20, Math.max(1, Number(w.cfg.followup_hours) || 4));
    const callMin = callOfferMinutes(w.cfg);
    const steps = w.cfg.followup_on ? [extraStep(w.cfg, 2), extraStep(w.cfg, 3), extraStep(w.cfg, 4)].filter(Boolean) : [];
    const soonestMs = Math.min(w.cfg.followup_on ? hours * 60 : 1e6, w.cfg.calloffer_on ? callMin : 1e6, ...steps.map((s) => s.minutes)) * 60000;
    const org = await db('organizations').where({ id: w.org_id }).first('timezone');
    const hour = localHour(at, org?.timezone && org.timezone !== 'UTC' ? org.timezone : 'Asia/Colombo');
    const night = hour < 8 || hour >= 21;
    if (night && !(w.cfg.calloffer_on && callMin < 60) && !steps.some((s) => s.minutes < 60)) continue;
    const convs = await db('conversations').where({ website_id: w.id, channel: 'whatsapp' }).whereNot('status', 'closed').whereNotNull('whatsapp_id')
      .where('last_message_at', '>=', new Date(nowMs - WINDOW_MS).toISOString()).where('last_message_at', '<=', new Date(nowMs - soonestMs).toISOString());
    for (const conv of convs) {
      const msgs = await db('messages').where({ conversation_id: conv.id, is_internal_note: false }).whereNot('sender_type', 'system').orderBy('created_at');
      const lastCustomer = msgs.filter((m) => m.sender_type === 'visitor').pop();
      if (!lastCustomer || new Date(lastCustomer.created_at).getTime() < nowMs - WINDOW_MS) continue; // outside the free window
      const after = msgs.filter((m) => m.created_at > lastCustomer.created_at);
      if (!after.length) continue;
      const lang = chatLanguage(msgs);
      const visitor = conv.visitor_id ? await db('visitors').where({ id: conv.visitor_id }).first('name') : null;
      const pick = (k) => fillReply(String({ si: w.cfg[`${k}_si`], ta: w.cfg[`${k}_ta`] }[lang] || w.cfg[k] || '').trim(), { name: visitor?.name, website: w.name, lang });
      // A follow-up: several messages (---), the last one with a call-time box when the step has followup{n}_call_form.
      const sendStep = (key, text) => (w.cfg[`${key}_call_form`]
        ? sendPartsWithForm(conv, w, w.cfg, text, { kind: 'call', lang, senderId: key, via: 'followup' })
        : postReplyParts(conv, text, { sender_type: 'bot', sender_name: w.cfg.agent_name || 'Support team', via: 'followup', sender_id: key }));
      // The call offer: the automatic details reply is the last message and has had no answer for callMin.
      if (w.cfg.calloffer_on && isAutoReply(after[after.length - 1]) && !after.some((m) => m.sender_id === CALLOFFER_ID)) {
        if (new Date(after[after.length - 1].created_at).getTime() > nowMs - callMin * 60000) continue; // not yet (the follow-up waits for it)
        if (night && callMin >= 60) continue;
        if (await wonOrLost(conv)) continue;
        const text = pick('calloffer_message');
        if (!text) continue;
        await postMessage(conv, { sender_type: 'bot', sender_id: CALLOFFER_ID, sender_name: w.cfg.agent_name || 'Support team', body: text, via: 'followup' });
        sent++; continue;
      }
      if (!w.cfg.followup_on) continue;
      const last = after[after.length - 1];
      if (STEP[last.sender_id]) { // a follow-up is the last message: the next step, if there is one
        const n = STEP[last.sender_id] + 1; const s = extraStep(w.cfg, n);
        if (!s || new Date(last.created_at).getTime() > nowMs - s.minutes * 60000 || (night && s.minutes >= 60) || await wonOrLost(conv)) continue;
        const text = pick(`followup${n}_message`);
        if (!text) continue;
        await sendStep(`followup${n}`, text);
        sent++; continue;
      }
      if (night) continue;
      if (after.some((m) => STEP[m.sender_id])) continue; // already followed up on this message (the team wrote after it)
      // What starts the follow-ups: with the WhatsApp form on, the messages after the submitted form; else details we sent.
      if (w.cfg.wa_form_on && w.cfg.wa_form_kind !== 'call' ? !after.some((m) => m.sender_id === 'wa_form') : !after.some(isDetails)) continue;
      if (new Date(after[after.length - 1].created_at).getTime() > nowMs - hours * 3600000) continue; // the team wrote recently
      if (await wonOrLost(conv)) continue;
      const text = pick('followup_message');
      if (!text) continue;
      await sendStep(FOLLOWUP_ID, text);
      sent++;
    }
  }
  return { sent };
}

async function wonOrLost(conv) {
  if (!conv.contact_id) return false;
  const c = await db('contacts').where({ id: conv.contact_id }).first('stage');
  return ['won', 'lost'].includes(c?.stage);
}

/**
 * A customer message on WhatsApp right after our call offer (nothing from the team in between, within a day) is their answer:
 * it becomes a call request on the "Need call" page, with a 🔔 for the team. More messages before anyone calls are added to it.
 */
export async function onCustomerMessage({ conversation: conv, message }) {
  if (message?.sender_type !== 'visitor' || !conv?.whatsapp_id) return null;
  if (/^(📞 Time for a call:|📝 Business name:)/.test(message.body || '')) return null; // a submitted form: waforms.js handles it
  const recent = await db('messages').where({ conversation_id: conv.id, is_internal_note: false }).whereNot('sender_type', 'system')
    .where('created_at', '>=', new Date(clock.now().getTime() - 86400000).toISOString()).orderBy('created_at', 'desc').limit(30);
  // With followup_calls on, an answer to a follow-up counts too (e.g. a follow-up that asks for a time for a meeting).
  const w = await db('websites').where({ id: conv.website_id }).first('widget_config');
  const followupCalls = !!fromJson(w?.widget_config, {}).followup_calls;
  const i = recent.findIndex((m) => m.sender_id === CALLOFFER_ID || (followupCalls && STEP[m.sender_id]));
  if (i < 0 || recent.slice(0, i).some((m) => m.sender_type !== 'visitor')) return null;
  const text = recent.slice(0, i).reverse().map((m) => String(m.body || '').trim()).filter(Boolean).join(' · ').slice(0, 300) || '(no text)';
  return upsertCallRequest(conv, { since: recent[i].created_at, title: text });
}

/**
 * A call request for this chat on Need call: the open one made since `since` (default: the last day) gets `title` (or `add` added to it);
 * otherwise a new one, with a 🔔 for the team.
 */
export async function upsertCallRequest(conv, { since = new Date(clock.now().getTime() - 86400000).toISOString(), title, add }) {
  const open = await db('tasks').where({ org_id: conv.org_id, conversation_id: conv.id, created_by: CALL_REQUEST }).whereNull('done_at').where('created_at', '>=', since).first();
  if (open) { await db('tasks').where({ id: open.id }).update({ title: String(title ?? `${open.title} · ${add}`).slice(0, 300) }); return open.id; }
  const text = String(title ?? add).slice(0, 300);
  const id = uuid();
  // notified_at is set: the request is shown on its own page, not sent as a "follow-up due" reminder.
  await db('tasks').insert({ id, org_id: conv.org_id, contact_id: conv.contact_id || null, conversation_id: conv.id, title: text, due_at: now(), assigned_user_id: null, created_by: CALL_REQUEST, notified_at: now(), created_at: now() });
  const [site, v] = await Promise.all([db('websites').where({ id: conv.website_id }).first('name'), db('visitors').where({ id: conv.visitor_id }).first('name', 'phone')]);
  await notifyOrgAdmins(conv.org_id, 'lead_update', { title: `📞 Call request: ${v?.name || v?.phone || 'Customer'}`, body: `${site?.name || 'WhatsApp'} · ${v?.phone || ''} · "${text}"`,
    action_url: '/app#/calls', action_label: 'Open Need call' }, `callreq:${id}`, { email: false }).catch((e) => console.error('[calls]', e.message));
  return id;
}

/** Call requests of the last `days` days for the "Need call" page: newest first, with the website (business), name and mobile number. */
export async function listCallRequests(orgId, { days = 14 } = {}) {
  const rows = await db('tasks as t').leftJoin('conversations as c', 'c.id', 't.conversation_id').leftJoin('websites as w', 'w.id', 'c.website_id')
    .leftJoin('visitors as v', 'v.id', 'c.visitor_id').leftJoin('contacts as ct', 'ct.id', 't.contact_id')
    .where({ 't.org_id': orgId, 't.created_by': CALL_REQUEST }).where('t.created_at', '>=', new Date(Date.now() - days * 86400000).toISOString())
    .orderBy('t.created_at', 'desc').limit(1000)
    .select('t.id', 't.title', 't.created_at', 't.done_at', 't.conversation_id', 't.contact_id', 'w.name as website', 'ct.name as contact_name', 'ct.phone as contact_phone', 'v.name as visitor_name', 'v.phone as visitor_phone');
  return rows.map((r) => ({ id: r.id, free_time: r.title, created_at: r.created_at, done: !!r.done_at, done_at: r.done_at, conversation_id: r.conversation_id, contact_id: r.contact_id,
    website: r.website || '', name: r.contact_name || r.visitor_name || '', phone: r.contact_phone || r.visitor_phone || '' }));
}
export async function openCallRequests(orgId) {
  const r = await db('tasks').where({ org_id: orgId, created_by: CALL_REQUEST }).whereNull('done_at').count({ n: '*' }).first();
  return Number(r.n);
}

let wiredCalls = false;
export function initCallRequests() {
  if (wiredCalls) return; wiredCalls = true;
  bus.on('message.created', (e) => { onCustomerMessage(e).catch((err) => console.error('[calls]', err.message)); });
}

let started = false;
export function startFollowUps() {
  initCallRequests();
  if (started || process.env.NODE_ENV === 'test') return; started = true;
  const tick = () => sendFollowUps().catch((e) => console.error('[followup]', e.message));
  setTimeout(tick, 90000).unref?.(); setInterval(tick, 60000).unref?.(); // every minute: the call offer can be minutes after the reply
}
