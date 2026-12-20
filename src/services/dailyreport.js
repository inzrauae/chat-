import { config } from '../config.js';
import { db, fromJson, toJson } from '../db/index.js';
import { sendToGroup } from './telegram.js';

/**
 * Morning report in Telegram (8:00 Sri Lanka time): yesterday's visits, where they came from, chats, new leads,
 * quotations and sales. A group linked to one website gets that website; a group for all websites gets the total
 * and one line per website. Each group can turn it off (Integrations → Telegram).
 */
const TZ_MIN = 330; // UTC+05:30
const SEND_HOUR = 8;
const SRC = { organic: 'Google search', google_ads: 'Google Ads', meta_ads: 'Facebook ads', social: 'Social media', ai: 'AI assistants', direct: 'Direct', referral: 'Other websites', email: 'Email', other_ads: 'Other ads' };
const CH = { widget: 'website', offline_form: 'website form', whatsapp: 'WhatsApp', email: 'email', messenger: 'Messenger', instagram: 'Instagram', api: 'API' };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const num = (n) => Number(n || 0).toLocaleString('en-US');
const rs = (n) => `Rs ${Math.round(Number(n) || 0).toLocaleString('en-US')}`;

/** The local day (YYYY-MM-DD) and its start / end in UTC. */
export const localDay = (t = Date.now()) => new Date(t + TZ_MIN * 60000).toISOString().slice(0, 10);
const bounds = (day) => { const from = new Date(Date.parse(`${day}T00:00:00Z`) - TZ_MIN * 60000); return [from.toISOString(), new Date(from.getTime() + 86400000).toISOString()]; };
const prevDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

/** Numbers for one day, for one website or (null) all of them. */
export async function dayStats(orgId, websiteId, day) {
  const [from, to] = bounds(day);
  const site = (q, col = 'website_id') => (websiteId ? q.where(col, websiteId) : q);
  const visits = await site(db('visits').where({ org_id: orgId }).where('created_at', '>=', from).where('created_at', '<', to).whereNot('source', 'bot'))
    .select('visitor_id', 'source', 'source_detail', 'utm_term');
  const convs = await site(db('conversations').where({ org_id: orgId }).where('created_at', '>=', from).where('created_at', '<', to)).select('channel');
  const leads = await site(db('contacts').where({ org_id: orgId }).where('created_at', '>=', from).where('created_at', '<', to)).select('utm_term');
  const won = await site(db('contacts').where({ org_id: orgId, stage: 'won' }).where('won_at', '>=', from).where('won_at', '<', to)).select('deal_value');
  const quotes = await site(db('erp_documents as d').join('conversations as c', 'c.id', 'd.conversation_id').where('d.org_id', orgId).where('d.kind', 'quotation')
    .where('d.created_at', '>=', from).where('d.created_at', '<', to), 'c.website_id').select('d.amount');
  const count = (rows, key) => rows.reduce((m, r) => { const k = key(r); if (k) m[k] = (m[k] || 0) + 1; return m; }, {});
  const top = (m, n) => Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    visits: visits.length, people: new Set(visits.map((v) => v.visitor_id)).size,
    sources: top(count(visits, (v) => v.source), 4), ai: top(count(visits.filter((v) => v.source === 'ai'), (v) => v.source_detail || 'Other'), 3),
    keywords: top(count(visits, (v) => v.utm_term && v.utm_term.trim().toLowerCase()), 3),
    chats: convs.length, channels: top(count(convs, (c) => c.channel || 'widget'), 4),
    leads: leads.length, quotes: quotes.length, quote_value: quotes.reduce((t, q) => t + (Number(q.amount) || 0), 0),
    won: won.length, won_value: won.reduce((t, w) => t + (Number(w.deal_value) || 0), 0),
  };
}

/** The report text (Telegram HTML). */
export async function buildReport(orgId, websiteId, day) {
  const sites = await db('websites').where({ org_id: orgId }).orderBy('created_at').select('id', 'name');
  const s = await dayStats(orgId, websiteId, day);
  const before = await dayStats(orgId, websiteId, prevDay(day));
  const change = before.visits ? Math.round(((s.visits - before.visits) / before.visits) * 100) : null;
  const name = websiteId ? sites.find((w) => w.id === websiteId)?.name || 'your website' : 'all websites';
  const date = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const L = [`📊 <b>Yesterday on ${esc(name)}</b> (${date})`, ''];
  L.push(`👥 Visits: <b>${num(s.visits)}</b>${change === null ? '' : ` (${change >= 0 ? '▲' : '▼'}${Math.abs(change)}% vs the day before)`} · ${num(s.people)} people`);
  if (s.sources.length) L.push(`🔎 From: ${s.sources.map(([k, n]) => `${esc(SRC[k] || k)} ${num(n)}`).join(' · ')}`);
  if (s.ai.length) L.push(`🤖 AI: ${s.ai.map(([k, n]) => `${esc(k)} ${num(n)}`).join(' · ')}`);
  if (s.keywords.length) L.push(`🔑 Ad keywords: ${s.keywords.map(([k, n]) => `"${esc(k)}" ${num(n)}`).join(' · ')}`);
  L.push(`💬 Chats: <b>${num(s.chats)}</b>${s.channels.length ? ` (${s.channels.map(([k, n]) => `${esc(CH[k] || k)} ${num(n)}`).join(', ')})` : ''}`);
  L.push(`🙋 New leads: <b>${num(s.leads)}</b>`);
  if (s.quotes) L.push(`📄 Quotations: ${num(s.quotes)} · ${rs(s.quote_value)}`);
  L.push(`🎉 Won: <b>${num(s.won)}</b>${s.won ? ` · ${rs(s.won_value)}` : ''}`);
  if (!websiteId && sites.length > 1) {
    L.push('', '<b>By website</b>');
    for (const w of sites) {
      const x = await dayStats(orgId, w.id, day);
      L.push(`• ${esc(w.name)}: ${num(x.visits)} visits · ${num(x.chats)} chats · ${num(x.leads)} leads${x.won ? ` · ${num(x.won)} won (${rs(x.won_value)})` : ''}`);
    }
  }
  if (!s.visits && !s.chats) L.push('', '<i>A quiet day: no visits or chats were recorded.</i>');
  return L.join('\n');
}

let running = false;
/** After 8:00 local time, send yesterday's report to every linked group that has not had it yet. Returns how many were sent. */
export async function sendDueReports(t = Date.now()) {
  if (running) return 0;
  const local = new Date(t + TZ_MIN * 60000);
  if (local.getUTCHours() < SEND_HOUR) return 0;
  running = true; let sent = 0;
  try {
    const day = prevDay(localDay(t));
    const groups = await db('integrations').where({ type: 'telegram', is_active: true });
    for (const g of groups) {
      const c = fromJson(g.config, {});
      if (!c.chat_id || c.daily_report === false || c.report_for >= day) continue;
      // Marked first, so a failure is not retried every 10 minutes all day.
      await db('integrations').where({ id: g.id }).update({ config: toJson({ ...fromJson((await db('integrations').where({ id: g.id }).first())?.config, {}), report_for: day }) });
      try {
        const html = await buildReport(g.org_id, g.website_id || null, day);
        await sendToGroup({ ...g, cfg: c }, html, { text: 'Open dashboard', url: `${config.appUrl}/app#/overview` });
        sent++;
      } catch (e) { console.error('[report]', e.message); }
    }
  } finally { running = false; }
  return sent;
}

let timer = null;
export function startDailyReports() {
  if (config.isTest || timer) return;
  const tick = () => sendDueReports().catch((e) => console.error('[report]', e.message));
  timer = setInterval(tick, 10 * 60000); timer.unref();
  setTimeout(tick, 90000).unref();
}
