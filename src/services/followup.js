import { db, fromJson } from '../db/index.js';
import { postMessage, DEFAULT_WIDGET, AUTO_REPLY_ID } from './chat.js';

/**
 * Automatic WhatsApp follow-up: the customer asked, we sent the details (the automatic details reply, or a team reply with a price,
 * a file or a long explanation), and the customer has not answered for `followup_hours`. One short message, in the customer's
 * language (සිංහල / English / தமிழ்), from the website's agent name, once per customer message.
 * Only inside WhatsApp's free 24-hour window (counted from the customer's last message, kept to 23 h to be safe): outside it
 * nothing is sent, so it never costs anything. Not at night (21:00–8:00 workspace time): it waits for the morning, if still in the window.
 * Not when the chat is closed, the lead is Won / Lost, or the customer or the team wrote after the details.
 */
export const FOLLOWUP_ID = 'followup'; // sender_id of the follow-up message
const WINDOW_MS = 23 * 3600000;
const SINHALA = /[\u0D80-\u0DFF]/g; const TAMIL = /[\u0B80-\u0BFF]/g;
const DETAILS = /\b(rs\.?|lkr)\s?\d|\d{1,3},\d{3}|price|package|quotation|මිල|පැකේජ|ගාස්තු|விலை|தொகுப்பு/i;

/** A message of ours that gives details: the automatic details reply, a file, a price, or a long explanation. */
const isDetails = (m) => (m.sender_type === 'bot' && m.sender_id === AUTO_REPLY_ID && !String(m.body || '').startsWith('Please choose your language'))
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

const localHour = (date, tz) => { try { return Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: tz }).format(date)); } catch { return date.getUTCHours(); } };

export async function sendFollowUps({ at = new Date() } = {}) {
  const nowMs = at.getTime();
  const sites = (await db('websites').where({ is_active: true }).select('id', 'org_id', 'name', 'widget_config'))
    .map((w) => ({ ...w, cfg: { ...DEFAULT_WIDGET, ...fromJson(w.widget_config, {}) } })).filter((w) => w.cfg.followup_on);
  let sent = 0;
  for (const w of sites) {
    const hours = Math.min(20, Math.max(1, Number(w.cfg.followup_hours) || 4));
    const org = await db('organizations').where({ id: w.org_id }).first('timezone');
    const hour = localHour(at, org?.timezone && org.timezone !== 'UTC' ? org.timezone : 'Asia/Colombo');
    if (hour < 8 || hour >= 21) continue;
    const convs = await db('conversations').where({ website_id: w.id, channel: 'whatsapp' }).whereNot('status', 'closed').whereNotNull('whatsapp_id')
      .where('last_message_at', '>=', new Date(nowMs - WINDOW_MS).toISOString()).where('last_message_at', '<=', new Date(nowMs - hours * 3600000).toISOString());
    for (const conv of convs) {
      const msgs = await db('messages').where({ conversation_id: conv.id, is_internal_note: false }).whereNot('sender_type', 'system').orderBy('created_at');
      const lastCustomer = msgs.filter((m) => m.sender_type === 'visitor').pop();
      if (!lastCustomer || new Date(lastCustomer.created_at).getTime() < nowMs - WINDOW_MS) continue; // outside the free window
      const after = msgs.filter((m) => m.created_at > lastCustomer.created_at);
      if (!after.length || after.some((m) => m.sender_id === FOLLOWUP_ID)) continue; // already followed up on this message
      if (!after.some(isDetails)) continue; // no details sent since the customer wrote
      if (new Date(after[after.length - 1].created_at).getTime() > nowMs - hours * 3600000) continue; // the team wrote recently
      if (conv.contact_id) {
        const c = await db('contacts').where({ id: conv.contact_id }).first('stage');
        if (['won', 'lost'].includes(c?.stage)) continue;
      }
      const lang = chatLanguage(msgs);
      const text = String({ si: w.cfg.followup_message_si, ta: w.cfg.followup_message_ta }[lang] || w.cfg.followup_message || '').trim();
      if (!text) continue;
      await postMessage(conv, { sender_type: 'bot', sender_id: FOLLOWUP_ID, sender_name: w.cfg.agent_name || 'Support team', body: text, via: 'followup' });
      sent++;
    }
  }
  return { sent };
}

let started = false;
export function startFollowUps() {
  if (started || process.env.NODE_ENV === 'test') return; started = true;
  const tick = () => sendFollowUps().catch((e) => console.error('[followup]', e.message));
  setTimeout(tick, 90000).unref?.(); setInterval(tick, 10 * 60000).unref?.();
}
