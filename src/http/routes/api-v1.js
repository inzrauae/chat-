import { z } from 'zod';
import { Router, validate, apiKeyAuth } from '../middleware.js';
import { db, fromJson, toJson, now } from '../../db/index.js';
import { uuid } from '../../lib/crypto.js';
import { notFound } from '../../lib/errors.js';
import * as chat from '../../services/chat.js';

/**
 * Public REST API for subscribers' own integrations. Authenticated with an organisation
 * API key, rate limited per organisation and metered against the monthly API quota.
 */
const r = Router();
r.use(apiKeyAuth);
const member = (req) => ({ role: 'admin', user_id: null, org_id: req.org.id });

r.get('/websites', async (req, res) => res.json({ data: await db('websites').where({ org_id: req.org.id }).select('id', 'name', 'url', 'platform', 'installed_at') }));
r.get('/conversations', async (req, res) => {
  const q = db('conversations').where({ org_id: req.org.id }).orderBy('last_message_at', 'desc').limit(Math.min(Number(req.query.limit) || 50, 200));
  if (req.query.status) q.where({ status: req.query.status });
  if (req.query.website_id) q.where({ website_id: req.query.website_id });
  res.json({ data: (await q).map((c) => ({ ...c, tags: fromJson(c.tags, []) })) });
});
r.get('/conversations/:id/messages', async (req, res) => {
  const c = await chat.getConversationFor(req.org.id, member(req), req.params.id);
  res.json({ data: (await db('messages').where({ conversation_id: c.id, is_internal_note: false }).orderBy('created_at')).map(chat.publicMessage) });
});
r.post('/conversations/:id/messages', async (req, res) => {
  const b = validate(z.object({ body: z.string().min(1).max(10000) }), req.body);
  const c = await chat.getConversationFor(req.org.id, member(req), req.params.id);
  res.status(201).json({ data: await chat.postMessage(c, { sender_type: 'agent', body: b.body }) });
});
r.get('/contacts', async (req, res) => res.json({ data: (await db('contacts').where({ org_id: req.org.id }).orderBy('created_at', 'desc').limit(200)).map((c) => ({ ...c, tags: fromJson(c.tags, []), attributes: fromJson(c.attributes, {}) })) }));
r.post('/contacts', async (req, res) => {
  const b = validate(z.object({ email: z.string().email(), name: z.string().max(200).optional(), phone: z.string().max(50).optional(), attributes: z.record(z.any()).optional(), tags: z.array(z.string()).optional() }), req.body);
  const existing = await db('contacts').where({ org_id: req.org.id, email: b.email.toLowerCase() }).first();
  if (existing) {
    await db('contacts').where({ id: existing.id }).update({ name: b.name ?? existing.name, phone: b.phone ?? existing.phone, attributes: toJson({ ...fromJson(existing.attributes, {}), ...(b.attributes || {}) }), updated_at: now() });
    return res.json({ data: { id: existing.id, updated: true } });
  }
  const row = { id: uuid(), org_id: req.org.id, email: b.email.toLowerCase(), name: b.name || null, phone: b.phone || null, attributes: toJson(b.attributes || {}), tags: toJson(b.tags || []), created_at: now() };
  await db('contacts').insert(row);
  res.status(201).json({ data: { id: row.id, created: true } });
});
r.get('/contacts/:id', async (req, res) => {
  const c = await db('contacts').where({ id: req.params.id, org_id: req.org.id }).first();
  if (!c) throw notFound();
  res.json({ data: { ...c, tags: fromJson(c.tags, []), attributes: fromJson(c.attributes, {}) } });
});
export default r;
