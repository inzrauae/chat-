import express from 'express';
import { z } from 'zod';
import { Router, validate, clientIp } from '../middleware.js';
import { db } from '../../db/index.js';
import { sha256 } from '../../lib/crypto.js';
import { forbidden, unauthorized } from '../../lib/errors.js';
import * as chat from '../../services/chat.js';
import { hit } from '../../services/ratelimit.js';
import { tooMany } from '../../lib/errors.js';
import * as files from '../../services/files.js';

/**
 * Public widget API (also used as a fallback when WebSockets are unavailable).
 * The website is identified by its public widget key; the visitor by an opaque token
 * kept in the visitor's browser. Conversations are always routed to the organisation
 * that owns the widget key — never to anyone else.
 */
const r = Router();
r.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.set('Access-Control-Allow-Headers', 'content-type, x-visitor-token, x-file-name');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Vary', 'Origin');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
r.use(express.json({ limit: '64kb' }));
const rawUpload = express.raw({ type: () => true, limit: files.MAX_BYTES + 1024 });

r.use('/:key', async (req, _res, next) => {
  if (!(await hit(`wip:${clientIp(req)}`, 300)).ok) throw tooMany();
  req.website = await chat.websiteByKey(req.params.key);
  if (!chat.originAllowed(req.website, req.headers.origin)) throw forbidden('This website is not allowed to use this widget.');
  next();
});

async function visitorFromReq(req) {
  const token = req.get('x-visitor-token');
  if (!token) throw unauthorized('Visitor session required');
  const v = await db('visitors').where({ token_hash: sha256(token), website_id: req.website.id }).first();
  if (!v) throw unauthorized('Unknown visitor');
  return v;
}

r.get('/:key/config', async (req, res) => res.json(await chat.widgetConfig(req.website)));

r.post('/:key/ping', async (req, res) => {
  await chat.markInstalled(req.website, req.body?.url);
  res.json({ ok: true });
});

r.post('/:key/session', async (req, res) => {
  const b = validate(z.object({ token: z.string().max(100).optional(), url: z.string().max(2000).optional(), title: z.string().max(500).optional(), referrer: z.string().max(2000).optional(),
    name: z.string().max(200).optional(), email: z.string().email().optional(), fbp: z.string().max(200).optional(), fbc: z.string().max(300).optional() }), req.body);
  await chat.markInstalled(req.website, b.url);
  const { visitor, token } = await chat.identifyVisitor(req.website, { ...b, token: b.token || req.get('x-visitor-token'), userAgent: req.get('user-agent'), ip: clientIp(req) });
  res.json({ visitor_token: token, visitor: { id: visitor.id, name: visitor.name, email: visitor.email, phone: visitor.phone || null }, ...(await chat.visitorHistory(visitor)) });
});

r.post('/:key/identify', async (req, res) => {
  const b = validate(z.object({ name: z.string().max(200).optional(), email: z.string().email().optional(), phone: z.string().max(50).refine((p) => !!chat.normalizePhone(p), 'Enter a valid phone number with country code, e.g. +94 77 123 4567').optional(), external_id: z.string().max(200).optional(), attributes: z.record(z.any()).optional() }), req.body);
  const v = await chat.updateVisitorIdentity(await visitorFromReq(req), b);
  res.json({ visitor: { id: v.id, name: v.name, email: v.email, phone: v.phone || null } });
});

r.get('/:key/messages', async (req, res) => res.json(await chat.visitorHistory(await visitorFromReq(req))));

/** Photo or document from the visitor: the file is the request body, its name in the x-file-name header. Send it with a message next. */
r.post('/:key/files', rawUpload, async (req, res) => {
  const v = await visitorFromReq(req);
  if (!(await hit(`wfile:${v.id}`, 30)).ok) throw tooMany('Too many files. Please wait a few minutes.');
  const file = await files.saveUpload(req.website.org_id, { type: 'visitor', id: v.id }, { name: decodeURIComponent(req.get('x-file-name') || 'file'), buffer: Buffer.isBuffer(req.body) ? req.body : null });
  res.status(201).json({ file });
});

r.post('/:key/messages', async (req, res) => {
  const b = validate(z.object({ body: z.string().max(5000).default(''), email: z.string().email().optional(), name: z.string().max(200).optional(), attachments: z.array(z.union([z.string(), z.object({ id: z.string() }).passthrough()])).max(10).optional() }), req.body);
  const visitor = await visitorFromReq(req);
  b.attachments = await files.resolveAttachments(req.website.org_id, { type: 'visitor', id: visitor.id }, b.attachments);
  const out = await chat.visitorMessage(req.website, visitor, b);
  res.status(201).json({ conversation_id: out.conversation.id, message: out.message });
});

r.post('/:key/rate', async (req, res) => {
  await chat.rateConversation(await visitorFromReq(req), req.body?.conversation_id, req.body?.rating);
  res.json({ ok: true });
});

r.post('/:key/campaigns/:id/:event', async (req, res) => {
  const col = req.params.event === 'engaged' ? 'engaged_count' : 'shown_count';
  await db('campaigns').where({ id: req.params.id, org_id: req.website.org_id }).increment(col, 1);
  res.json({ ok: true });
});

export default r;
