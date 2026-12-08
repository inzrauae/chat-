import { db, fromJson } from '../db/index.js';
import { clock, addDays, DAY } from '../lib/clock.js';
import { subscriptionMrrUsd, getPlanById } from './billing.js';
import { toUsd } from '../lib/settings.js';
import { orgVisitorCount } from './presence.js';

/**
 * SaaS business intelligence for the Platform Super Admin.
 * Everything is computed from real subscriptions, subscription events, payments and
 * invoices. Internal and demonstration organisations are excluded everywhere.
 */
const commercialOrgIds = () => db('organizations').where({ is_internal: false, is_demo: false }).select('id');

export function bucketKey(iso, granularity) {
  const d = new Date(iso);
  if (granularity === 'year') return String(d.getUTCFullYear());
  if (granularity === 'month') return iso.slice(0, 7);
  if (granularity === 'week') {
    const day = (d.getUTCDay() + 6) % 7; // Monday start
    return new Date(d.getTime() - day * DAY).toISOString().slice(0, 10);
  }
  return iso.slice(0, 10);
}

function buckets(from, to, granularity) {
  const keys = []; let d = new Date(from);
  while (d <= to) {
    const k = bucketKey(d.toISOString(), granularity);
    if (!keys.includes(k)) keys.push(k);
    d = new Date(d.getTime() + DAY);
  }
  return keys;
}

const pct = (a, b) => (b ? Math.round((a / b) * 10000) / 100 : 0);

export async function platformMetrics({ from, to, granularity = 'day' } = {}) {
  to = to ? new Date(to) : clock.now();
  from = from ? new Date(from) : addDays(to, -30);
  const fromIso = from.toISOString(); const toIso = to.toISOString();
  const orgIds = commercialOrgIds();

  // --- recurring revenue (current state)
  const current = await db('subscriptions').whereIn('org_id', orgIds).where({ is_current: true });
  let mrr = 0; const byPlan = {}; let paying = 0; let trialing = 0;
  for (const s of current) {
    if (s.status === 'trialing') trialing++;
    const v = await subscriptionMrrUsd(s);
    if (v > 0) {
      paying++; mrr += v;
      const plan = await getPlanById(s.plan_id);
      byPlan[plan.code] = byPlan[plan.code] || { plan: plan.name, mrr_usd: 0, customers: 0 };
      byPlan[plan.code].mrr_usd += v; byPlan[plan.code].customers++;
    }
  }
  const activeSubs = current.filter((s) => ['active', 'past_due', 'grace'].includes(s.status)).length;

  // --- events in range
  const events = await db('subscription_events').whereIn('org_id', orgIds).whereBetween('occurred_at', [fromIso, toIso]);
  const count = (...types) => events.filter((e) => types.includes(e.type)).length;
  const newSubs = count('activated', 'converted');
  const cancelled = count('cancelled');
  const expired = count('expired', 'trial_expired');
  const churnedPaid = events.filter((e) => ['cancelled', 'expired', 'downgraded'].includes(e.type) && e.mrr_before_usd > 0 && e.mrr_after_usd === 0).length;
  const lostMrr = events.reduce((t, e) => t + Math.max(0, e.mrr_before_usd - e.mrr_after_usd), 0);
  const gainedMrr = events.reduce((t, e) => t + Math.max(0, e.mrr_after_usd - e.mrr_before_usd), 0);
  const startMrr = Math.max(0, mrr - gainedMrr + lostMrr);
  const startPaying = Math.max(0, paying - newSubs + churnedPaid);

  // --- conversions (all time, commercial orgs)
  const all = await db('subscription_events').whereIn('org_id', orgIds).select('org_id', 'type');
  const trialsStarted = new Set(all.filter((e) => e.type === 'trial_started').map((e) => e.org_id));
  const convertedOrgs = new Set(all.filter((e) => e.type === 'converted').map((e) => e.org_id));
  const trialsEnded = new Set(all.filter((e) => ['converted', 'trial_expired'].includes(e.type)).map((e) => e.org_id));
  const everPaid = new Set(all.filter((e) => ['activated', 'converted', 'upgraded'].includes(e.type)).map((e) => e.org_id));
  const totalOrgs = Number((await db('organizations').where({ is_internal: false, is_demo: false }).whereNull('parent_org_id').count({ c: '*' }).first()).c);

  // --- payments in range
  const payments = await db('payments as p').join('organizations as o', 'o.id', 'p.org_id').where({ 'o.is_internal': false, 'o.is_demo': false })
    .whereBetween('p.created_at', [fromIso, toIso]).select('p.*', 'o.country');
  const ok = payments.filter((p) => ['succeeded', 'refunded', 'partially_refunded'].includes(p.status));
  let refunds = 0; for (const p of ok) refunds += p.refunded_amount ? await toUsd(p.refunded_amount, p.currency) : 0;
  const gross = ok.reduce((t, p) => t + p.amount_usd, 0);
  const revenue = gross - refunds;
  const failed = payments.filter((p) => p.status === 'failed');
  const group = (rows, key) => rows.reduce((m, p) => { const k = p[key] || 'unknown'; m[k] = (m[k] || 0) + p.amount_usd; return m; }, {});

  const openInv = await db('invoices').whereIn('org_id', orgIds).where({ status: 'open' });
  let outstanding = 0; for (const i of openInv) outstanding += await toUsd(i.total, i.currency);

  // --- costs
  const expenses = await db('platform_expenses').whereBetween('incurred_on', [fromIso.slice(0, 10), toIso.slice(0, 10)]);
  const exp = expenses.reduce((m, e) => { m[e.category] = (m[e.category] || 0) + e.amount_usd; return m; }, {});
  const totalExp = Object.values(exp).reduce((a, b) => a + b, 0);

  // --- time series
  const keys = buckets(from, to, granularity);
  const series = Object.fromEntries(keys.map((k) => [k, { period: k, revenue_usd: 0, new_subscriptions: 0, churned: 0, mrr_change_usd: 0, failed_payments: 0 }]));
  for (const p of ok) { const k = bucketKey(p.created_at, granularity); if (series[k]) series[k].revenue_usd += p.amount_usd; }
  for (const p of failed) { const k = bucketKey(p.created_at, granularity); if (series[k]) series[k].failed_payments++; }
  for (const e of events) {
    const k = bucketKey(e.occurred_at, granularity); if (!series[k]) continue;
    if (['activated', 'converted'].includes(e.type)) series[k].new_subscriptions++;
    if (['cancelled', 'expired'].includes(e.type) && e.mrr_before_usd > 0) series[k].churned++;
    series[k].mrr_change_usd += e.mrr_after_usd - e.mrr_before_usd;
  }

  const customerChurn = pct(churnedPaid, startPaying);
  const arpa = paying ? Math.round(mrr / paying) : 0;
  const monthsInRange = Math.max(1, (to - from) / (30 * DAY));
  const monthlyChurn = startPaying ? churnedPaid / startPaying / monthsInRange : 0;
  return {
    range: { from: fromIso, to: toIso, granularity },
    mrr_usd: mrr, arr_usd: mrr * 12, total_revenue_usd: revenue, gross_revenue_usd: gross, refunds_usd: refunds,
    new_subscriptions: newSubs, active_subscriptions: activeSubs, paying_customers: paying, cancelled_subscriptions: cancelled, expired_subscriptions: expired,
    trial_customers: trialing,
    free_to_paid_conversion_pct: pct(everPaid.size, totalOrgs),
    trial_to_paid_conversion_pct: pct([...trialsEnded].filter((o) => convertedOrgs.has(o)).length, trialsEnded.size),
    trials_started: trialsStarted.size,
    customer_churn_pct: customerChurn, revenue_churn_pct: pct(lostMrr, startMrr),
    arpa_usd: arpa, ltv_usd: monthlyChurn > 0 ? Math.round(arpa / monthlyChurn) : null,
    revenue_by_plan: Object.values(byPlan),
    revenue_by_country: group(ok, 'country'), revenue_by_provider: group(ok, 'provider'),
    failed_payments: { count: failed.length, amount_usd: (await Promise.all(failed.map((p) => toUsd(p.amount, p.currency)))).reduce((a, b) => a + b, 0) },
    outstanding_usd: outstanding, outstanding_invoices: openInv.length,
    expenses_usd: { infrastructure: exp.infrastructure || 0, ai: exp.ai || 0, whatsapp: exp.whatsapp || 0, email: exp.email || 0, other: exp.other || 0, total: totalExp },
    gross_margin_pct: revenue ? pct(revenue - totalExp, revenue) : null,
    series: Object.values(series),
  };
}

// ------------------------------------------------------------------ subscriber analytics

export async function orgAnalytics(orgId, ent, { days = 30, websiteId } = {}) {
  const since = addDays(clock.now(), -days).toISOString();
  let convQ = db('conversations').where({ org_id: orgId }).where('created_at', '>=', since);
  if (websiteId) convQ = convQ.where({ website_id: websiteId });
  const convs = await convQ;
  const byDay = {};
  for (const c of convs) { const k = c.created_at.slice(0, 10); byDay[k] = (byDay[k] || 0) + 1; }
  const responded = convs.filter((c) => c.first_response_at);
  const avgFirst = responded.length ? Math.round(responded.reduce((t, c) => t + (new Date(c.first_response_at) - new Date(c.created_at)), 0) / responded.length / 1000) : null;
  const rated = convs.filter((c) => c.rating);
  const out = {
    days, conversations: convs.length, open: convs.filter((c) => c.status === 'open').length, closed: convs.filter((c) => c.status === 'closed').length,
    missed: convs.filter((c) => c.channel === 'offline_form').length,
    avg_first_response_seconds: avgFirst, satisfaction: rated.length ? Math.round(rated.reduce((t, c) => t + c.rating, 0) / rated.length * 10) / 10 : null,
    conversations_by_day: Object.entries(byDay).sort().map(([day, count]) => ({ day, count })),
    live_visitors: orgVisitorCount(orgId),
    by_website: Object.values(convs.reduce((m, c) => { m[c.website_id] = m[c.website_id] || { website_id: c.website_id, conversations: 0 }; m[c.website_id].conversations++; return m; }, {})),
  };
  if (ent.features.has('team_reports') || ent.features.has('advanced_reporting')) {
    const users = await db('memberships as m').join('users as u', 'u.id', 'm.user_id').where('m.org_id', orgId).select('u.id', 'u.name');
    out.team = users.map((u) => {
      const mine = convs.filter((c) => c.assigned_user_id === u.id);
      const r = mine.filter((c) => c.first_response_at);
      const rt = mine.filter((c) => c.rating);
      return { user_id: u.id, name: u.name, conversations: mine.length, closed: mine.filter((c) => c.status === 'closed').length,
        avg_first_response_seconds: r.length ? Math.round(r.reduce((t, c) => t + (new Date(c.first_response_at) - new Date(c.created_at)), 0) / r.length / 1000) : null,
        satisfaction: rt.length ? Math.round(rt.reduce((t, c) => t + c.rating, 0) / rt.length * 10) / 10 : null };
    });
  }
  if (ent.features.has('topic_insights')) {
    const stop = new Set('the and for you with that this have are can how what when where your our from about please hello there would like need want help'.split(' '));
    const freq = {};
    for (const c of convs) for (const w of String(c.subject || '').toLowerCase().match(/[a-z]{4,}/g) || []) if (!stop.has(w)) freq[w] = (freq[w] || 0) + 1;
    out.topics = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([topic, count]) => ({ topic, count }));
    out.tags = Object.entries(convs.flatMap((c) => fromJson(c.tags, [])).reduce((m, t) => { m[t] = (m[t] || 0) + 1; return m; }, {})).map(([tag, count]) => ({ tag, count }));
  }
  if (ent.features.has('conversion_radar')) {
    // Engaged visitors (many page views) who have not chatted yet: prime candidates for a proactive invitation.
    out.conversion_radar = await db('visitors').where({ org_id: orgId }).where('last_seen_at', '>=', addDays(clock.now(), -1).toISOString()).where('page_views', '>=', 4)
      .whereNotIn('id', db('conversations').where({ org_id: orgId }).whereNotNull('visitor_id').select('visitor_id'))
      .orderBy('page_views', 'desc').limit(20).select('id', 'name', 'email', 'current_url', 'page_views', 'visits', 'country', 'last_seen_at');
  }
  return out;
}
