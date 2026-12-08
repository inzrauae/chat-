import { z } from 'zod';
import { Router, validate, requireUser, clientIp } from '../middleware.js';
import * as auth from '../../services/auth.js';
import { invitationInfo, acceptInvitation, listUserOrgs } from '../../services/orgs.js';
import { hit } from '../../services/ratelimit.js';
import { tooMany, badRequest, forbidden } from '../../lib/errors.js';
import { config } from '../../config.js';
import { randomString } from '../../lib/crypto.js';
import { db } from '../../db/index.js';

const r = Router();
const cookieOpts = { httpOnly: true, sameSite: 'lax', secure: config.isProd, maxAge: 30 * 86400000, path: '/' };

function startSession(res, user) {
  const token = auth.issueToken(user);
  res.cookie(auth.SESSION_COOKIE, token, cookieOpts);
  return token;
}
async function throttle(req, bucket, limit = 10) {
  if (!(await hit(`${bucket}:${clientIp(req)}`, limit, 15 * 60000)).ok) throw tooMany('Too many attempts. Please wait a few minutes.');
}

const password = z.string().min(8, 'Password must be at least 8 characters').max(200);
r.post('/register', async (req, res) => {
  await throttle(req, 'register', 20);
  const b = validate(z.object({ name: z.string().trim().min(1).max(200), email: z.string().email().max(255), password, company_name: z.string().max(200).optional(),
    invite_token: z.string().optional(), referral_code: z.string().max(60).optional(), coupon_code: z.string().max(60).optional() }), req.body);
  if (config.personalMode && !b.invite_token) throw forbidden('Sign-up is disabled. Ask the owner for an invitation.');
  const { user, org } = await auth.register({ name: b.name, email: b.email, password: b.password, companyName: b.company_name, inviteToken: b.invite_token,
    referralCode: b.referral_code || req.cookies?.al_ref, couponCode: b.coupon_code, ip: clientIp(req) });
  const token = startSession(res, user);
  res.status(201).json({ user: auth.publicUser(user), org: { id: org.id, slug: org.slug, name: org.name }, token });
});

r.post('/login', async (req, res) => {
  await throttle(req, 'login', 20);
  const b = validate(z.object({ email: z.string().email(), password: z.string().min(1) }), req.body);
  const user = await auth.login(b.email, b.password);
  const token = startSession(res, user);
  res.json({ user: auth.publicUser(user), token });
});

r.post('/logout', (_req, res) => { res.clearCookie(auth.SESSION_COOKIE, { path: '/' }); res.json({ ok: true }); });

r.get('/me', requireUser, async (req, res) => {
  res.json({ user: auth.publicUser(req.user), organizations: await listUserOrgs(req.user.id) });
});

r.patch('/me', requireUser, async (req, res) => {
  const b = validate(z.object({ name: z.string().min(1).max(200).optional(), locale: z.string().max(10).optional(), password: password.optional(), current_password: z.string().optional() }), req.body);
  const upd = {};
  if (b.name) upd.name = b.name;
  if (b.locale) upd.locale = b.locale;
  if (b.password) {
    const { checkPassword, hashPassword } = await import('../../lib/crypto.js');
    if (req.user.password_hash && !(await checkPassword(b.current_password || '', req.user.password_hash))) throw badRequest('Current password is incorrect');
    upd.password_hash = await hashPassword(b.password);
  }
  if (Object.keys(upd).length) await db('users').where({ id: req.user.id }).update(upd);
  res.json({ user: auth.publicUser(await db('users').where({ id: req.user.id }).first()) });
});

r.post('/verify-email', async (req, res) => {
  const user = await auth.verifyEmail(String(req.body?.token || ''));
  res.json({ user: auth.publicUser(user) });
});
r.post('/resend-verification', requireUser, async (req, res) => {
  await throttle(req, 'resend', 5);
  if (!req.user.email_verified_at) await auth.sendVerification(req.user);
  res.json({ ok: true });
});
r.post('/forgot-password', async (req, res) => {
  await throttle(req, 'forgot', 5);
  await auth.requestPasswordReset(String(req.body?.email || ''));
  res.json({ ok: true });
});
r.post('/reset-password', async (req, res) => {
  const b = validate(z.object({ token: z.string(), password }), req.body);
  await auth.resetPassword(b.token, b.password);
  res.json({ ok: true });
});

// Invitations
r.get('/invitations/:token', async (req, res) => {
  const { email, role, org_name } = await invitationInfo(req.params.token);
  const exists = !!(await db('users').where({ email }).first());
  res.json({ email, role, org_name, account_exists: exists });
});
r.post('/invitations/:token/accept', requireUser, async (req, res) => {
  const org = await acceptInvitation(req.params.token, req.user);
  await db('users').where({ id: req.user.id }).update({ last_org_id: org.id });
  res.json({ org: { id: org.id, name: org.name } });
});

// Google sign-in
r.get('/google', (req, res) => {
  if (!config.google.clientId) return res.redirect('/login?error=google_not_configured');
  const state = randomString(24);
  res.cookie('al_oauth_state', state, { ...cookieOpts, maxAge: 600000 });
  res.redirect(auth.googleAuthUrl(state));
});
r.get('/google/callback', async (req, res) => {
  if (!req.query.state || req.query.state !== req.cookies?.al_oauth_state) return res.redirect('/login?error=oauth_state');
  try {
    const { user, created } = await auth.googleCallback(String(req.query.code), { referralCode: req.cookies?.al_ref, ip: clientIp(req) });
    startSession(res, user);
    res.redirect(created ? '/app#/onboarding' : '/app');
  } catch { res.redirect('/login?error=google_failed'); }
});

export default r;
