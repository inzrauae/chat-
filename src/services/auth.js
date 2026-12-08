import jwt from 'jsonwebtoken';
import { db, now } from '../db/index.js';
import { config } from '../config.js';
import { uuid, randomString, sha256, hashPassword, checkPassword } from '../lib/crypto.js';
import { addDays, clock } from '../lib/clock.js';
import { badRequest, conflict, unauthorized } from '../lib/errors.js';
import { sendMail } from '../lib/mailer.js';
import { createOrganization, acceptInvitation, setLifecycle } from './orgs.js';
import { attributeReferral } from './affiliates.js';
import { getSetting } from '../lib/settings.js';

export const SESSION_COOKIE = 'al_session';

export function issueToken(user) {
  return jwt.sign({ sub: user.id }, config.jwtSecret, { expiresIn: '30d' });
}
export async function userFromToken(token) {
  try {
    const { sub } = jwt.verify(token, config.jwtSecret);
    const user = await db('users').where({ id: sub }).first();
    return user && !user.disabled ? user : null;
  } catch { return null; }
}
export const publicUser = (u) => u && ({ id: u.id, email: u.email, name: u.name, avatar_url: u.avatar_url, email_verified: !!u.email_verified_at, platform_role: u.platform_role || null, last_org_id: u.last_org_id });

async function createToken(userId, type, days = 2) {
  const token = randomString(40);
  await db('auth_tokens').insert({ id: uuid(), user_id: userId, type, token_hash: sha256(token), expires_at: addDays(clock.now(), days).toISOString(), created_at: now() });
  return token;
}
async function consumeToken(token, type) {
  const row = await db('auth_tokens').where({ token_hash: sha256(token || ''), type }).first();
  if (!row || row.used_at || row.expires_at < now()) throw badRequest('This link is invalid or has expired.');
  await db('auth_tokens').where({ id: row.id }).update({ used_at: now() });
  return row;
}

export async function sendVerification(user) {
  const token = await createToken(user.id, 'verify_email', 3);
  await sendMail({ to: user.email, subject: 'Verify your email address',
    text: `Hi ${user.name},\n\nConfirm your email to activate your workspace:\n${config.appUrl}/verify-email?token=${token}\n\nThis link expires in 3 days.` });
  return token;
}

/**
 * Self-service registration. A new customer always receives their own isolated workspace,
 * unless they are accepting an invitation into an existing organisation.
 */
export async function register({ name, email, password, companyName, inviteToken, referralCode, couponCode, ip }) {
  if (!(await getSetting('signup_enabled')) && !inviteToken) throw badRequest('Registration is currently closed.');
  email = String(email).trim().toLowerCase();
  if (await db('users').where({ email }).first()) throw conflict('An account with this email already exists. Please log in.');
  const user = { id: uuid(), email, name: name.trim(), password_hash: password ? await hashPassword(password) : null, created_at: now() };
  await db('users').insert(user);

  let org = null;
  if (inviteToken) {
    org = await acceptInvitation(inviteToken, user, { verifyEmail: true });
    await db('users').where({ id: user.id }).update({ email_verified_at: now() }); // invite link proves ownership of the address
    user.email_verified_at = now();
  } else {
    org = await createOrganization(user, { name: companyName || `${user.name}'s workspace` });
    await attributeReferral({ orgId: org.id, userEmail: email, referralCode, couponCode, ip }).catch(() => {});
    await sendVerification(user);
  }
  await db('users').where({ id: user.id }).update({ last_org_id: org.id });
  return { user: await db('users').where({ id: user.id }).first(), org };
}

export async function verifyEmail(token) {
  const row = await consumeToken(token, 'verify_email');
  await db('users').where({ id: row.user_id }).update({ email_verified_at: now() });
  const owned = await db('organizations').where({ owner_user_id: row.user_id, lifecycle_status: 'email_verification_pending' });
  for (const o of owned) await setLifecycle(o.id, 'onboarding', { reason: 'email_verified' });
  return db('users').where({ id: row.user_id }).first();
}

export async function login(email, password) {
  const user = await db('users').where({ email: String(email).trim().toLowerCase() }).first();
  if (!user || user.disabled || !(await checkPassword(password, user.password_hash))) throw unauthorized('Invalid email or password.');
  await db('users').where({ id: user.id }).update({ last_login_at: now() });
  return user;
}

export async function requestPasswordReset(email) {
  const user = await db('users').where({ email: String(email).trim().toLowerCase() }).first();
  if (!user) return; // do not reveal whether an account exists
  const token = await createToken(user.id, 'reset_password', 1);
  await sendMail({ to: user.email, subject: 'Reset your password', text: `Reset your password: ${config.appUrl}/reset-password?token=${token}\nIf you did not request this, ignore this email.` });
}
export async function resetPassword(token, password) {
  const row = await consumeToken(token, 'reset_password');
  await db('users').where({ id: row.user_id }).update({ password_hash: await hashPassword(password), updated_at: now() });
}

// ------------------------------------------------------------- Google sign-in (OAuth 2.0 / OIDC)
export function googleAuthUrl(state) {
  const p = new URLSearchParams({ client_id: config.google.clientId, redirect_uri: `${config.appUrl}/api/auth/google/callback`, response_type: 'code', scope: 'openid email profile', state, prompt: 'select_account' });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}
export async function googleCallback(code, { referralCode, ip } = {}) {
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: config.google.clientId, client_secret: config.google.clientSecret, redirect_uri: `${config.appUrl}/api/auth/google/callback`, grant_type: 'authorization_code' }),
  });
  if (!tokenRes.ok) throw unauthorized('Google sign-in failed.');
  const { access_token } = await tokenRes.json();
  const profile = await (await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${access_token}` } })).json();
  if (!profile.email || !profile.email_verified) throw unauthorized('Your Google account email is not verified.');
  const email = profile.email.toLowerCase();
  let user = await db('users').where({ google_id: profile.sub }).first() || await db('users').where({ email }).first();
  if (user) {
    await db('users').where({ id: user.id }).update({ google_id: profile.sub, email_verified_at: user.email_verified_at || now(), avatar_url: user.avatar_url || profile.picture, last_login_at: now() });
    return { user: await db('users').where({ id: user.id }).first(), created: false };
  }
  user = { id: uuid(), email, name: profile.name || email, google_id: profile.sub, avatar_url: profile.picture, email_verified_at: now(), created_at: now() };
  await db('users').insert(user);
  const org = await createOrganization(user, { name: `${user.name}'s workspace` });
  await attributeReferral({ orgId: org.id, userEmail: email, referralCode, ip }).catch(() => {});
  await db('users').where({ id: user.id }).update({ last_org_id: org.id });
  return { user, created: true };
}
