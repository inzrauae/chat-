import express from 'express';
import { ZodError } from 'zod';
import { db, now } from '../db/index.js';
import { AppError, unauthorized, forbidden, notFound, tooMany, badRequest } from '../lib/errors.js';
import { userFromToken, SESSION_COOKIE } from '../services/auth.js';
import { resolveMembership, ROLE_RANK } from '../services/orgs.js';
import { sha256 } from '../lib/crypto.js';
import { getEntitlements, consume } from '../services/entitlements.js';
import { hit } from '../services/ratelimit.js';
import { config } from '../config.js';

/** Router whose handlers may be async; rejected promises go to the error handler. */
export function Router() {
  const r = express.Router({ mergeParams: true });
  for (const m of ['get', 'post', 'put', 'patch', 'delete', 'use', 'all']) {
    const orig = r[m].bind(r);
    r[m] = (...args) => orig(...args.map((a) => (typeof a === 'function' && a.length < 4 ? (req, res, next) => Promise.resolve(a(req, res, next)).catch(next) : a)));
  }
  return r;
}

export function validate(schema, data) {
  const r = schema.safeParse(data ?? {});
  if (!r.success) throw badRequest('Validation failed', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
}

export const clientIp = (req) => (req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress || '').slice(0, 64);

/** Session from httpOnly cookie or `Authorization: Bearer <jwt>`. */
export async function loadUser(req, _res, next) {
  try {
    const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null;
    const token = req.cookies?.[SESSION_COOKIE] || (bearer && !bearer.startsWith('alk_') ? bearer : null);
    if (token) req.user = await userFromToken(token);
    next();
  } catch (e) { next(e); }
}

export function requireUser(req, _res, next) { if (!req.user) return next(unauthorized()); next(); }

/**
 * Tenant isolation gate. Every /api/orgs/:orgId route passes through here; the request
 * only proceeds when the signed-in user is a member of that organisation (or an
 * owner/admin of its parent agency). Handlers must scope every query by req.org.id.
 */
export async function requireOrg(req, _res, next) {
  try {
    if (!req.user) throw unauthorized();
    const access = await resolveMembership(req.user.id, req.params.orgId);
    if (!access) throw notFound('Workspace not found'); // 404, never reveal existence of other tenants
    req.org = access.org;
    req.member = { ...access.membership, role: access.role };
    const rl = await hit(`user:${req.user.id}`, 600); // per-user dashboard API safety net
    if (!rl.ok) throw tooMany();
    next();
  } catch (e) { next(e); }
}

export const requireRole = (min) => (req, _res, next) => {
  if ((ROLE_RANK[req.member?.role] || 0) < ROLE_RANK[min]) return next(forbidden(`This action requires the ${min} role.`));
  next();
};

export const requirePlatform = (...roles) => (req, _res, next) => {
  if (!req.user) return next(unauthorized());
  const r = req.user.platform_role;
  if (!r || (roles.length && !roles.includes(r) && r !== 'super_admin')) return next(forbidden('Platform staff access required.'));
  next();
};

export const requireFeature = (feature) => async (req, _res, next) => {
  try {
    const ent = req.ent || (req.ent = await getEntitlements(req.org.id));
    if (!ent.features.has(feature)) {
      throw new AppError(402, 'feature_unavailable', `"${feature}" is not included in your current plan.`, { feature, upgrade_url: '/app#/billing' });
    }
    next();
  } catch (e) { next(e); }
};

/** Public REST API authentication with organisation API keys + per-org rate limits and monthly quota. */
export async function apiKeyAuth(req, _res, next) {
  try {
    const raw = req.headers['x-api-key'] || (req.headers.authorization?.startsWith('Bearer alk_') ? req.headers.authorization.slice(7) : null);
    if (!raw) throw unauthorized('API key required');
    const key = await db('api_keys').where({ key_hash: sha256(raw) }).whereNull('revoked_at').first();
    if (!key) throw unauthorized('Invalid API key');
    const ent = await getEntitlements(key.org_id);
    if (!ent.features.has('api_access')) throw new AppError(402, 'feature_unavailable', 'API access is not included in your plan.');
    if (ent.restricted) throw new AppError(402, 'account_restricted', 'Workspace is restricted.');
    const rl = await hit(`api:${key.org_id}`, ent.limits.api_rate_per_minute ?? 60);
    if (!rl.ok) throw tooMany('API rate limit exceeded', { retry_after_ms: rl.reset - Date.now() });
    await consume(key.org_id, 'api_calls', 1, { ent });
    db('api_keys').where({ id: key.id }).update({ last_used_at: now() }).catch(() => {});
    req.org = ent.org; req.ent = ent; req.apiKey = key;
    req.member = { role: 'admin', user_id: null, org_id: key.org_id };
    next();
  } catch (e) { next(e); }
}

export function errorHandler(err, req, res, _next) {
  if (err instanceof AppError) return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  if (err instanceof ZodError) return res.status(400).json({ error: { code: 'bad_request', message: 'Validation failed', details: err.issues } });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: { code: 'payload_too_large', message: 'Payload too large' } });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'bad_request', message: 'Invalid JSON' } });
  console.error('[error]', req.method, req.originalUrl, err);
  res.status(500).json({ error: { code: 'internal', message: config.isProd ? 'Something went wrong' : err.message } });
}
