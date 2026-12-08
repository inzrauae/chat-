import os from 'node:os';
import { z } from 'zod';
import { Router, validate, requirePlatform } from '../middleware.js';
import { db, toJson, fromJson, now } from '../../db/index.js';
import { uuid } from '../../lib/crypto.js';
import { badRequest, notFound, forbidden } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { allSettings, setSetting, toUsd, DEFAULT_SETTINGS } from '../../lib/settings.js';
import { platformMetrics } from '../../services/metrics.js';
import * as billing from '../../services/billing.js';
import { getEntitlements, serializeEntitlements, parsePlan, getUsage } from '../../services/entitlements.js';
import { FEATURES, LIMITS } from '../../services/catalog.js';
import { setLifecycle, LIFECYCLE } from '../../services/orgs.js';
import { presenceStats, orgVisitorCount } from '../../services/presence.js';
import * as support from '../../services/support.js';
import { markPayoutPaid } from '../../services/affiliates.js';
import { runLifecycleJobs } from '../../services/lifecycle.js';
import { period } from '../../lib/clock.js';
import { adapters } from '../../services/payments/index.js';
import { publicUser } from '../../services/auth.js';

/** Platform Super Admin API. Platform roles: super_admin (all), admin, finance, support. */
const r = Router();
r.use(requirePlatform());
const staff = (req) => req.user;
const act = (req, action, meta = {}) => audit({ orgId: meta.orgId || null, actorId: req.user.id, actorType: 'platform', action, targetType: meta.type, targetId: meta.id, meta: meta.meta, ip: req.ip });

r.get('/me', (req, res) => res.json({ user: publicUser(req.user) }));

// ------------------------------------------------------------------ revenue analytics
r.get('/metrics', requirePlatform('finance', 'admin'), async (req, res) => {
  res.json(await platformMetrics({ from: req.query.from, to: req.query.to, granularity: ['day', 'week', 'month', 'year'].includes(req.query.granularity) ? req.query.granularity : 'day' }));
});

// ------------------------------------------------------------------ organisations
r.get('/organizations', async (req, res) => {
  const q = db('organizations as o').leftJoin('users as u', 'u.id', 'o.owner_user_id')
    .leftJoin('subscriptions as s', function j() { this.on('s.org_id', 'o.id').andOn('s.is_current', db.raw('?', [true])); })
    .leftJoin('plans as p', 'p.id', 's.plan_id')
    .select('o.id', 'o.name', 'o.slug', 'o.country', 'o.lifecycle_status', 'o.is_internal', 'o.is_demo', 'o.is_agency', 'o.parent_org_id', 'o.created_at',
      'u.email as owner_email', 'u.name as owner_name', 'p.code as plan_code', 'p.name as plan_name', 's.status as subscription_status', 's.current_period_end')
    .orderBy('o.created_at', 'desc').limit(Math.min(Number(req.query.limit) || 100, 500)).offset(Number(req.query.offset) || 0);
  if (req.query.q) q.where((x) => x.where('o.name', 'like', `%${req.query.q}%`).orWhere('o.slug', 'like', `%${req.query.q}%`).orWhere('u.email', 'like', `%${req.query.q}%`));
  if (req.query.status) q.where('o.lifecycle_status', req.query.status);
  if (req.query.plan) q.where('p.code', req.query.plan);
  res.json({ organizations: (await q).map((o) => ({ ...o, is_internal: !!o.is_internal, is_demo: !!o.is_demo, is_agency: !!o.is_agency })), lifecycle_statuses: LIFECYCLE });
});

r.get('/organizations/:id', async (req, res) => {
  const o = await db('organizations').where({ id: req.params.id }).first();
  if (!o) throw notFound();
  const ent = await getEntitlements(o.id);
  const usage = {};
  for (const [k, d] of Object.entries(LIMITS)) if (d.metric) usage[k] = await getUsage(o.id, d.metric);
  res.json({
    organization: { ...o, branding: fromJson(o.branding, {}), reseller_settings: fromJson(o.reseller_settings, {}), client_limits: fromJson(o.client_limits, {}), onboarding: fromJson(o.onboarding, {}), billing_details: fromJson(o.billing_details, {}) },
    entitlements: serializeEntitlements(ent), usage, live_visitors: orgVisitorCount(o.id),
    members: await db('memberships as m').join('users as u', 'u.id', 'm.user_id').where('m.org_id', o.id).select('u.id', 'u.name', 'u.email', 'm.role', 'm.status'),
    websites: await db('websites').where({ org_id: o.id }).select('id', 'name', 'url', 'installed_at', 'last_seen_at', 'is_active'),
    subscriptions: await db('subscriptions as s').join('plans as p', 'p.id', 's.plan_id').where('s.org_id', o.id).orderBy('s.created_at', 'desc').select('s.*', 'p.code as plan_code'),
    invoices: await db('invoices').where({ org_id: o.id }).orderBy('created_at', 'desc').limit(50),
    payments: await db('payments').where({ org_id: o.id }).orderBy('created_at', 'desc').limit(50),
    clients: await db('organizations').where({ parent_org_id: o.id }).select('id', 'name', 'lifecycle_status'),
    events: await db('subscription_events').where({ org_id: o.id }).orderBy('occurred_at', 'desc').limit(50),
  });
});

r.patch('/organizations/:id', requirePlatform('admin'), async (req, res) => {
  const o = await db('organizations').where({ id: req.params.id }).first();
  if (!o) throw notFound();
  const b = validate(z.object({ name: z.string().max(200).optional(), is_demo: z.boolean().optional(), is_agency: z.boolean().optional(), is_internal: z.boolean().optional(),
    lifecycle_status: z.enum(LIFECYCLE).optional(), reseller_settings: z.object({ enabled: z.boolean().optional(), max_clients: z.number().int().nullable().optional(), allowed_plan_codes: z.array(z.string()).optional() }).optional() }), req.body);
  if (b.is_internal !== undefined && staff(req).platform_role !== 'super_admin') throw forbidden('Only a Platform Super Admin can change internal status.');
  const upd = {};
  for (const k of ['name', 'is_demo', 'is_agency', 'is_internal']) if (b[k] !== undefined) upd[k] = b[k];
  if (b.reseller_settings) upd.reseller_settings = toJson({ ...fromJson(o.reseller_settings, {}), ...b.reseller_settings });
  if (Object.keys(upd).length) await db('organizations').where({ id: o.id }).update({ ...upd, updated_at: now() });
  if (b.lifecycle_status) {
    await setLifecycle(o.id, b.lifecycle_status, { by: req.user.id });
    if (b.lifecycle_status === 'suspended') await db('subscriptions').where({ org_id: o.id, is_current: true }).update({ status: 'suspended' });
    if (b.lifecycle_status === 'subscription_active') await db('subscriptions').where({ org_id: o.id, is_current: true, status: 'suspended' }).update({ status: 'active' });
  }
  await act(req, 'admin.organization_updated', { orgId: o.id, type: 'organization', id: o.id, meta: b });
  res.json({ ok: true });
});

r.post('/organizations/:id/subscription', requirePlatform('admin', 'finance'), async (req, res) => {
  const b = validate(z.object({ plan_code: z.string(), interval: z.enum(['month', 'year', 'lifetime']).optional(), currency: z.string().length(3).optional(), quantity: z.number().int().min(1).optional(),
    custom_limits: z.record(z.number().int().nonnegative().nullable()).optional(), custom_features: z.array(z.string()).optional(), custom_amount: z.number().int().nonnegative().optional(),
    contract_ref: z.string().max(200).optional(), period_days: z.number().int().min(1).max(3650).optional() }), req.body);
  if (!await db('organizations').where({ id: req.params.id }).first()) throw notFound();
  const sub = await billing.adminAssignPlan(req.params.id, b, req.user);
  res.json({ subscription: sub });
});
r.post('/organizations/:id/invoices', requirePlatform('finance', 'admin'), async (req, res) => {
  const b = validate(z.object({ description: z.string().min(1).max(300), amount: z.number().int().positive(), currency: z.string().length(3), due_days: z.number().int().min(0).max(90).optional() }), req.body);
  res.status(201).json({ invoice: await billing.issueManualInvoice(req.params.id, b, req.user) });
});
r.post('/organizations/:id/lifecycle-jobs', requirePlatform('admin'), async (_req, res) => res.json(await runLifecycleJobs()));

// ------------------------------------------------------------------ plans & features (dynamic entitlement engine)
const planSchema = z.object({
  code: z.string().regex(/^[a-z0-9_-]+$/).max(50), name: z.string().min(1).max(100), description: z.string().max(1000).optional().nullable(),
  is_public: z.boolean().optional(), is_active: z.boolean().optional(), is_internal: z.boolean().optional(), is_free: z.boolean().optional(), contact_sales: z.boolean().optional(),
  pricing_model: z.enum(['flat', 'per_agent']).optional(), trial_days: z.number().int().min(0).max(365).optional(), sort_order: z.number().int().optional(),
  features: z.array(z.string()).optional(), limits: z.record(z.number().int().nonnegative().nullable()).optional(), highlights: z.array(z.string().max(200)).optional(),
  prices: z.array(z.object({ currency: z.string().length(3), interval: z.enum(['month', 'year', 'lifetime']), amount: z.number().int().nonnegative(), is_active: z.boolean().optional() })).optional(),
});
async function planOut(p) {
  return { ...parsePlan(p), prices: await db('plan_prices').where({ plan_id: p.id }),
    subscribers: Number((await db('subscriptions').where({ plan_id: p.id, is_current: true }).count({ c: '*' }).first()).c) };
}
async function savePrices(planId, prices) {
  if (!prices) return;
  for (const pr of prices) {
    const ex = await db('plan_prices').where({ plan_id: planId, currency: pr.currency, interval: pr.interval }).first();
    if (ex) await db('plan_prices').where({ id: ex.id }).update({ amount: pr.amount, is_active: pr.is_active ?? true, updated_at: now() });
    else await db('plan_prices').insert({ id: uuid(), plan_id: planId, currency: pr.currency, interval: pr.interval, amount: pr.amount, is_active: pr.is_active ?? true, created_at: now() });
  }
}
function checkKeys(b) {
  for (const f of b.features || []) if (!FEATURES[f]) throw badRequest(`Unknown feature: ${f}`);
  for (const k of Object.keys(b.limits || {})) if (!LIMITS[k]) throw badRequest(`Unknown limit: ${k}`);
}
r.get('/plans', async (_req, res) => res.json({ plans: await Promise.all((await db('plans').orderBy('sort_order')).map(planOut)), features: FEATURES, limits: LIMITS }));
r.post('/plans', requirePlatform('admin'), async (req, res) => {
  const b = validate(planSchema, req.body); checkKeys(b);
  if (b.is_internal && staff(req).platform_role !== 'super_admin') throw forbidden();
  if (await db('plans').where({ code: b.code }).first()) throw badRequest('Plan code already exists');
  const id = uuid();
  const { prices, ...p } = b;
  await db('plans').insert({ id, ...p, features: toJson(p.features || []), limits: toJson(p.limits || {}), highlights: toJson(p.highlights || []), created_at: now() });
  await savePrices(id, prices);
  await act(req, 'admin.plan_created', { type: 'plan', id, meta: { code: b.code } });
  res.status(201).json({ plan: await planOut(await db('plans').where({ id }).first()) });
});
r.patch('/plans/:id', requirePlatform('admin'), async (req, res) => {
  const p = await db('plans').where({ id: req.params.id }).first();
  if (!p) throw notFound();
  const b = validate(planSchema.partial(), req.body); checkKeys(b);
  const { prices, ...rest } = b;
  const upd = { ...rest, updated_at: now() };
  for (const k of ['features', 'limits', 'highlights']) if (rest[k]) upd[k] = toJson(rest[k]);
  await db('plans').where({ id: p.id }).update(upd);
  await savePrices(p.id, prices);
  await act(req, 'admin.plan_updated', { type: 'plan', id: p.id, meta: Object.keys(b) });
  res.json({ plan: await planOut(await db('plans').where({ id: p.id }).first()) });
});
r.post('/plans/:id/duplicate', requirePlatform('admin'), async (req, res) => {
  const p = await db('plans').where({ id: req.params.id }).first();
  if (!p) throw notFound();
  const id = uuid(); let code = `${p.code}-copy`;
  for (let i = 2; await db('plans').where({ code }).first(); i++) code = `${p.code}-copy${i}`;
  await db('plans').insert({ ...p, id, code, name: `${p.name} (copy)`, is_active: false, is_public: false, created_at: now(), updated_at: null });
  for (const pr of await db('plan_prices').where({ plan_id: p.id })) await db('plan_prices').insert({ ...pr, id: uuid(), plan_id: id, created_at: now() });
  await act(req, 'admin.plan_duplicated', { type: 'plan', id, meta: { from: p.code } });
  res.status(201).json({ plan: await planOut(await db('plans').where({ id }).first()) });
});

// Add-ons and coupons
r.get('/addons', async (_req, res) => res.json({ addons: (await db('addons')).map((a) => ({ ...a, prices: fromJson(a.prices, {}), limit_increments: fromJson(a.limit_increments, {}), is_active: !!a.is_active })) }));
r.put('/addons/:code', requirePlatform('admin'), async (req, res) => {
  const b = validate(z.object({ name: z.string().max(100), kind: z.enum(['recurring', 'one_time']), prices: z.record(z.number().int().nonnegative()), limit_increments: z.record(z.number().int()), is_active: z.boolean().optional() }), req.body);
  const ex = await db('addons').where({ code: req.params.code }).first();
  const row = { name: b.name, kind: b.kind, prices: toJson(b.prices), limit_increments: toJson(b.limit_increments), is_active: b.is_active ?? true };
  if (ex) await db('addons').where({ id: ex.id }).update({ ...row, updated_at: now() });
  else await db('addons').insert({ id: uuid(), code: req.params.code, ...row, created_at: now() });
  res.json({ ok: true });
});
r.get('/coupons', async (_req, res) => res.json({ coupons: (await db('coupons').orderBy('created_at', 'desc')).map((c) => ({ ...c, plan_codes: fromJson(c.plan_codes), is_active: !!c.is_active })) }));
r.post('/coupons', requirePlatform('admin', 'finance'), async (req, res) => {
  const b = validate(z.object({ code: z.string().regex(/^[A-Za-z0-9_-]+$/).max(50), percent_off: z.number().int().min(1).max(100).optional(), amount_off: z.number().int().positive().optional(),
    currency: z.string().length(3).optional(), duration: z.enum(['once', 'repeating', 'forever']).default('once'), duration_months: z.number().int().min(1).max(120).optional(),
    max_redemptions: z.number().int().positive().optional(), plan_codes: z.array(z.string()).optional(), valid_until: z.string().optional(), affiliate_id: z.string().optional() })
    .refine((x) => !!x.percent_off !== !!x.amount_off, 'Provide either percent_off or amount_off'), req.body);
  if (await db('coupons').whereRaw('lower(code) = ?', [b.code.toLowerCase()]).first()) throw badRequest('Coupon code exists');
  const row = { id: uuid(), ...b, plan_codes: b.plan_codes ? toJson(b.plan_codes) : null, created_at: now() };
  await db('coupons').insert(row);
  await act(req, 'admin.coupon_created', { type: 'coupon', id: row.id, meta: { code: b.code } });
  res.status(201).json({ coupon: row });
});
r.patch('/coupons/:id', requirePlatform('admin', 'finance'), async (req, res) => {
  const b = validate(z.object({ is_active: z.boolean().optional(), max_redemptions: z.number().int().positive().nullable().optional(), valid_until: z.string().nullable().optional() }), req.body);
  if (!await db('coupons').where({ id: req.params.id }).update(b)) throw notFound();
  res.json({ ok: true });
});

// ------------------------------------------------------------------ payments
r.get('/payments', requirePlatform('finance', 'admin'), async (req, res) => {
  const q = db('payments as p').join('organizations as o', 'o.id', 'p.org_id').leftJoin('invoices as i', 'i.id', 'p.invoice_id')
    .select('p.*', 'o.name as org_name', 'o.is_internal', 'o.is_demo', 'i.number as invoice_number').orderBy('p.created_at', 'desc').limit(200);
  if (req.query.status) q.where('p.status', req.query.status);
  if (req.query.provider) q.where('p.provider', req.query.provider);
  res.json({ payments: await q, providers: adapters.map((a) => ({ code: a.code, label: a.label, enabled: a.enabled(), currencies: a.currencies })) });
});
r.get('/invoices', requirePlatform('finance', 'admin'), async (req, res) => {
  const q = db('invoices as i').join('organizations as o', 'o.id', 'i.org_id').select('i.*', 'o.name as org_name').orderBy('i.created_at', 'desc').limit(200);
  if (req.query.status) q.where('i.status', req.query.status);
  res.json({ invoices: (await q).map((i) => ({ ...i, lines: fromJson(i.lines, []), action: fromJson(i.action) })) });
});
r.post('/invoices/:id/mark-paid', requirePlatform('finance'), async (req, res) => res.json(await billing.markInvoicePaidManually(req.params.id, req.body?.reference, req.user)));
r.post('/invoices/:id/void', requirePlatform('finance'), async (req, res) => {
  if (!await db('invoices').where({ id: req.params.id, status: 'open' }).update({ status: 'void', updated_at: now() })) throw badRequest('Only open invoices can be voided');
  await act(req, 'admin.invoice_voided', { type: 'invoice', id: req.params.id });
  res.json({ ok: true });
});
r.post('/payments/:id/refund', requirePlatform('finance'), async (req, res) => {
  await billing.refundPayment(req.params.id, req.body?.amount, req.user);
  res.json({ ok: true });
});

// ------------------------------------------------------------------ expenses (for gross margin)
r.get('/expenses', requirePlatform('finance'), async (_req, res) => res.json({ expenses: await db('platform_expenses').orderBy('incurred_on', 'desc').limit(500) }));
r.post('/expenses', requirePlatform('finance'), async (req, res) => {
  const b = validate(z.object({ category: z.enum(['infrastructure', 'ai', 'whatsapp', 'email', 'other']), amount: z.number().int().positive(), currency: z.string().length(3), incurred_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), note: z.string().max(500).optional() }), req.body);
  const row = { id: uuid(), ...b, amount_usd: await toUsd(b.amount, b.currency), created_at: now() };
  await db('platform_expenses').insert(row);
  res.status(201).json({ expense: row });
});
r.delete('/expenses/:id', requirePlatform('finance'), async (req, res) => { await db('platform_expenses').where({ id: req.params.id }).delete(); res.json({ ok: true }); });

// ------------------------------------------------------------------ resources & servers
r.get('/resources', async (_req, res) => {
  const p = period();
  const rows = await db('usage_counters as u').join('organizations as o', 'o.id', 'u.org_id').whereIn('u.period', [p, 'total'])
    .select('u.org_id', 'o.name', 'u.metric', 'u.value').orderBy('u.value', 'desc').limit(500);
  const byOrg = {};
  for (const r2 of rows) { byOrg[r2.org_id] = byOrg[r2.org_id] || { org_id: r2.org_id, name: r2.name, live_visitors: orgVisitorCount(r2.org_id) }; byOrg[r2.org_id][r2.metric] = Number(r2.value); }
  const totals = {};
  for (const r2 of rows) totals[r2.metric] = (totals[r2.metric] || 0) + Number(r2.value);
  res.json({ period: p, totals, top_consumers: Object.values(byOrg).sort((a, b) => (b.conversations || 0) - (a.conversations || 0)).slice(0, 50), presence: presenceStats() });
});

const lag = { value: 0 };
setInterval(() => { const s = process.hrtime.bigint(); setImmediate(() => { lag.value = Number(process.hrtime.bigint() - s) / 1e6; }); }, 5000).unref();
r.get('/servers', async (_req, res) => {
  let dbOk = true; const t = Date.now();
  try { await db.raw('select 1'); } catch { dbOk = false; }
  const mem = process.memoryUsage();
  res.json({
    node: { pid: process.pid, version: process.version, uptime_s: Math.round(process.uptime()), rss_mb: Math.round(mem.rss / 1048576), heap_used_mb: Math.round(mem.heapUsed / 1048576), event_loop_lag_ms: Math.round(lag.value * 10) / 10 },
    host: { hostname: os.hostname(), cpus: os.cpus().length, load_avg: os.loadavg(), free_mem_mb: Math.round(os.freemem() / 1048576), total_mem_mb: Math.round(os.totalmem() / 1048576) },
    database: { client: db.client.config.client, ok: dbOk, latency_ms: Date.now() - t }, realtime: presenceStats(),
    counts: Object.fromEntries(await Promise.all(['organizations', 'users', 'websites', 'conversations', 'messages'].map(async (tb) => [tb, Number((await db(tb).count({ c: '*' }).first()).c)]))),
  });
});

// ------------------------------------------------------------------ system configuration & security
r.get('/settings', requirePlatform('admin'), async (_req, res) => res.json({ settings: await allSettings(), defaults: DEFAULT_SETTINGS }));
r.put('/settings/:key', requirePlatform('super_admin'), async (req, res) => {
  if (!(req.params.key in DEFAULT_SETTINGS)) throw badRequest('Unknown setting');
  await setSetting(req.params.key, req.body?.value);
  await act(req, 'admin.setting_changed', { meta: { key: req.params.key } });
  res.json({ ok: true });
});
r.get('/users', requirePlatform('admin'), async (req, res) => {
  const q = db('users').select('id', 'name', 'email', 'platform_role', 'email_verified_at', 'disabled', 'last_login_at', 'created_at').orderBy('created_at', 'desc').limit(200);
  if (req.query.q) q.where((x) => x.where('email', 'like', `%${req.query.q}%`).orWhere('name', 'like', `%${req.query.q}%`));
  if (req.query.staff) q.whereNotNull('platform_role');
  res.json({ users: await q });
});
r.patch('/users/:id', requirePlatform('super_admin'), async (req, res) => {
  const b = validate(z.object({ platform_role: z.enum(['super_admin', 'admin', 'finance', 'support']).nullable().optional(), disabled: z.boolean().optional() }), req.body);
  if (req.params.id === req.user.id) throw badRequest('You cannot change your own platform access.');
  if (!await db('users').where({ id: req.params.id }).update(b)) throw notFound();
  await act(req, 'admin.user_updated', { type: 'user', id: req.params.id, meta: b });
  res.json({ ok: true });
});
r.get('/audit-logs', requirePlatform('admin'), async (req, res) => {
  const q = db('audit_logs as a').leftJoin('users as u', 'u.id', 'a.actor_user_id').leftJoin('organizations as o', 'o.id', 'a.org_id')
    .select('a.*', 'u.email as actor_email', 'o.name as org_name').orderBy('a.created_at', 'desc').limit(300);
  if (req.query.org_id) q.where('a.org_id', req.query.org_id);
  if (req.query.action) q.where('a.action', 'like', `${req.query.action}%`);
  res.json({ logs: (await q).map((l) => ({ ...l, meta: fromJson(l.meta) })) });
});

// ------------------------------------------------------------------ customer support (platform side)
r.get('/tickets', requirePlatform('support', 'admin'), async (req, res) => {
  const q = db('support_tickets as t').join('organizations as o', 'o.id', 't.org_id').join('users as u', 'u.id', 't.user_id')
    .select('t.*', 'o.name as org_name', 'u.email as user_email').orderBy('t.created_at', 'desc').limit(300);
  if (req.query.status) q.where('t.status', req.query.status);
  res.json({ tickets: await q });
});
r.get('/tickets/:id', requirePlatform('support', 'admin'), async (req, res) => res.json({ ticket: await support.ticketWithMessages(req.params.id, { staff: true }) }));
r.post('/tickets/:id/replies', requirePlatform('support', 'admin'), async (req, res) => {
  await support.replyTicket(req.params.id, req.user, String(req.body?.body || ''), { staff: true });
  res.status(201).json({ ok: true });
});
r.patch('/tickets/:id', requirePlatform('support', 'admin'), async (req, res) => {
  const b = validate(z.object({ status: z.enum(support.TICKET_STATUSES).optional(), priority: z.enum(support.TICKET_PRIORITIES).optional(), assigned_admin_id: z.string().nullable().optional() }), req.body);
  if (!await db('support_tickets').where({ id: req.params.id }).update({ ...b, updated_at: now() })) throw notFound();
  res.json({ ok: true });
});

// ------------------------------------------------------------------ content: blog, help/KB, FAQ, docs, announcements, status page, leads
r.get('/content', async (req, res) => res.json({ items: await db('content_items').where(req.query.type ? { type: req.query.type } : {}).orderBy('created_at', 'desc') }));
r.post('/content', requirePlatform('admin', 'support'), async (req, res) => {
  const b = validate(z.object({ type: z.enum(['blog', 'help', 'faq', 'doc', 'announcement', 'solution', 'integration']), slug: z.string().regex(/^[a-z0-9-]+$/).max(200), title: z.string().min(1).max(300),
    excerpt: z.string().max(1000).optional(), body: z.string().max(200000).optional(), category: z.string().max(80).optional(), is_published: z.boolean().optional() }), req.body);
  const ex = await db('content_items').where({ type: b.type, slug: b.slug }).first();
  if (ex) await db('content_items').where({ id: ex.id }).update({ ...b, updated_at: now() });
  else await db('content_items').insert({ id: uuid(), ...b, published_at: now(), created_at: now() });
  res.json({ ok: true });
});
r.delete('/content/:id', requirePlatform('admin'), async (req, res) => { await db('content_items').where({ id: req.params.id }).delete(); res.json({ ok: true }); });
r.get('/status-components', async (_req, res) => res.json({ components: await db('status_components').orderBy('sort_order') }));
r.put('/status-components/:id', requirePlatform('admin', 'support'), async (req, res) => {
  const b = validate(z.object({ name: z.string().max(100).optional(), status: z.enum(['operational', 'degraded', 'partial_outage', 'major_outage', 'maintenance']).optional(), message: z.string().max(1000).nullable().optional(), sort_order: z.number().int().optional() }), req.body);
  const ex = await db('status_components').where({ id: req.params.id }).first();
  if (ex) await db('status_components').where({ id: ex.id }).update({ ...b, updated_at: now() });
  else await db('status_components').insert({ id: req.params.id === 'new' ? uuid() : req.params.id, name: b.name || 'Component', status: b.status || 'operational', message: b.message || null, sort_order: b.sort_order || 0, created_at: now() });
  res.json({ ok: true });
});
r.get('/leads', async (_req, res) => res.json({ leads: await db('leads').orderBy('created_at', 'desc').limit(300) }));
r.patch('/leads/:id', async (req, res) => { await db('leads').where({ id: req.params.id }).update({ status: String(req.body?.status || 'contacted') }); res.json({ ok: true }); });

// ------------------------------------------------------------------ affiliate programme administration
r.get('/affiliates', requirePlatform('admin', 'finance'), async (_req, res) => {
  const rows = await db('affiliates as a').join('users as u', 'u.id', 'a.user_id').select('a.*', 'u.name', 'u.email').orderBy('a.created_at', 'desc');
  const out = [];
  for (const a of rows) {
    out.push({ ...a, application: fromJson(a.application), referrals: Number((await db('referrals').where({ affiliate_id: a.id }).count({ c: '*' }).first()).c),
      flagged_referrals: Number((await db('referrals').where({ affiliate_id: a.id, flagged: true }).count({ c: '*' }).first()).c),
      earned_usd: (await db('commissions').where({ affiliate_id: a.id }).whereIn('status', ['approved', 'paid']).sum({ s: 'amount_usd' }).first()).s || 0 });
  }
  res.json({ affiliates: out });
});
r.patch('/affiliates/:id', requirePlatform('admin'), async (req, res) => {
  const b = validate(z.object({ status: z.enum(['pending', 'approved', 'rejected', 'suspended']).optional(), commission_percent: z.number().int().min(0).max(100).nullable().optional(),
    recurring: z.boolean().nullable().optional(), recurring_months: z.number().int().min(1).max(120).nullable().optional() }), req.body);
  if (!await db('affiliates').where({ id: req.params.id }).update({ ...b, updated_at: now() })) throw notFound();
  await act(req, 'admin.affiliate_updated', { type: 'affiliate', id: req.params.id, meta: b });
  res.json({ ok: true });
});
r.get('/commissions', requirePlatform('finance', 'admin'), async (req, res) => {
  const q = db('commissions as c').join('affiliates as a', 'a.id', 'c.affiliate_id').join('users as u', 'u.id', 'a.user_id').select('c.*', 'a.code', 'u.email').orderBy('c.created_at', 'desc').limit(300);
  if (req.query.status) q.where('c.status', req.query.status);
  res.json({ commissions: await q });
});
r.patch('/commissions/:id', requirePlatform('finance'), async (req, res) => {
  const b = validate(z.object({ status: z.enum(['approved', 'rejected']) }), req.body);
  if (!await db('commissions').where({ id: req.params.id, status: 'pending' }).update({ status: b.status, updated_at: now() })) throw badRequest('Only pending commissions can be reviewed');
  res.json({ ok: true });
});
r.patch('/referrals/:id', requirePlatform('admin'), async (req, res) => {
  await db('referrals').where({ id: req.params.id }).update({ flagged: !!req.body?.flagged, flag_reason: req.body?.flagged ? String(req.body?.reason || 'manual') : null });
  res.json({ ok: true });
});
r.get('/payouts', requirePlatform('finance'), async (_req, res) => res.json({ payouts: await db('payouts as p').join('affiliates as a', 'a.id', 'p.affiliate_id').join('users as u', 'u.id', 'a.user_id').select('p.*', 'a.code', 'u.email', 'a.payout_details').orderBy('p.created_at', 'desc') }));
r.post('/payouts/:id/paid', requirePlatform('finance'), async (req, res) => { await markPayoutPaid(req.params.id, String(req.body?.reference || '')); res.json({ ok: true }); });

export default r;
