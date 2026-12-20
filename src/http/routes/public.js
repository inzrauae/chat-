import { z } from 'zod';
import { Router, validate, clientIp } from '../middleware.js';
import { db, fromJson, now } from '../../db/index.js';
import { listPublicPlans } from '../../services/billing.js';
import { availableProviders } from '../../services/payments/index.js';
import { getSetting } from '../../lib/settings.js';
import { uuid } from '../../lib/crypto.js';
import { hit } from '../../services/ratelimit.js';
import { tooMany, notFound } from '../../lib/errors.js';
import { FEATURES, LIMITS } from '../../services/catalog.js';
import { googleFile } from '../../services/adconversions.js';
import { config } from '../../config.js';

const r = Router();

r.get('/config', async (_req, res) => {
  res.json({ platform_name: await getSetting('platform_name'), currencies: await getSetting('currencies'), google_enabled: !!config.google.clientId,
    signup_enabled: config.personalMode ? false : await getSetting('signup_enabled'), affiliate_enabled: !config.personalMode && (await getSetting('affiliate')).enabled,
    personal_mode: config.personalMode,
    web_push_public_key: config.webPush.publicKey || null });
});

r.get('/plans', async (_req, res) => {
  res.json({ plans: await listPublicPlans(), features: FEATURES, limits: LIMITS,
    addons: (await db('addons').where({ is_active: true })).map((a) => ({ code: a.code, name: a.name, kind: a.kind, prices: fromJson(a.prices, {}), limit_increments: fromJson(a.limit_increments, {}) })) });
});

r.get('/payment-providers', async (req, res) => res.json({ providers: availableProviders(req.query.currency) }));

r.post('/leads', async (req, res) => {
  if (!(await hit(`lead:${clientIp(req)}`, 5, 3600000)).ok) throw tooMany();
  const b = validate(z.object({ kind: z.enum(['sales', 'partner']).default('sales'), name: z.string().min(1).max(200), email: z.string().email(), company: z.string().max(200).optional(),
    phone: z.string().max(50).optional(), message: z.string().max(5000).optional() }), req.body);
  await db('leads').insert({ id: uuid(), ...b, created_at: now() });
  res.status(201).json({ ok: true });
});

r.get('/content/:type', async (req, res) => {
  const rows = await db('content_items').where({ type: req.params.type, is_published: true }).orderBy('published_at', 'desc')
    .select('slug', 'title', 'excerpt', 'category', 'published_at');
  res.json({ items: rows });
});
r.get('/content/:type/:slug', async (req, res) => {
  const row = await db('content_items').where({ type: req.params.type, slug: req.params.slug, is_published: true }).first();
  if (!row) throw notFound();
  res.json({ item: row });
});

/** Google Ads downloads Won sales from here on a schedule (the link holds a secret; ?website_id= keeps one website). */
r.get('/google-ads/:token.csv', async (req, res) => {
  if (!(await hit(`gads:${clientIp(req)}`, 60)).ok) throw tooMany();
  const csv = await googleFile(req.params.token, req.query.website_id ? String(req.query.website_id) : null);
  if (csv === null) throw notFound('Not found');
  res.set('Content-Type', 'text/csv; charset=utf-8').set('Cache-Control', 'no-store').send(csv);
});
r.get('/status', async (_req, res) => {
  const comps = await db('status_components').orderBy('sort_order');
  const worst = comps.find((c) => c.status === 'major_outage') ? 'major_outage' : comps.find((c) => c.status !== 'operational') ? 'degraded' : 'operational';
  res.json({ overall: worst, components: comps });
});

export default r;
