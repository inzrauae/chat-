import { db, fromJson, toJson, now } from '../db/index.js';
import { uuid, randomString, sha256 } from '../lib/crypto.js';
import { badRequest } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { config } from '../config.js';
import { encryptSecret, decryptSecret } from './email.js';
import { connectionAlert } from './notifications.js';

/**
 * Google Meet: one click in a chat creates a new meeting and sends the link to the customer.
 * Each workspace uses its own Google Cloud "Web application" client (id + secret) and connects one Google account by OAuth.
 * Only the narrowest scope is requested: meetings created by this app.
 */
const TYPE = 'google_meet';
export const SCOPE = 'https://www.googleapis.com/auth/meetings.space.created';
export const redirectUri = () => `${config.appUrl}/api/google/callback`;
export const http = { fetch: (...a) => fetch(...a) }; // replaced in tests
const tokens = new Map(); // integration id → { token, exp }

const rowFor = (orgId) => db('integrations').where({ org_id: orgId, type: TYPE }).first();
const cfgOf = (row) => fromJson(row?.config, {}) || {};
async function save(id, patch) {
  const row = await db('integrations').where({ id }).first();
  await db('integrations').where({ id }).update({ config: toJson({ ...cfgOf(row), ...patch }), updated_at: now() });
}

export async function status(orgId, { admin = false } = {}) {
  const c = cfgOf(await rowFor(orgId));
  const connected = !!c.refresh_token_enc;
  return admin ? { connected, client_id: c.client_id || '', has_secret: !!c.client_secret_enc, last_error: c.last_error || null, connected_at: c.connected_at || null, redirect_uri: redirectUri() } : { connected };
}

/** Save the keys from Google Cloud. New keys need a new "Connect Google". */
export async function saveKeys(orgId, { client_id, client_secret }, actor) {
  client_id = String(client_id || '').trim(); client_secret = String(client_secret || '').trim();
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(client_id)) throw badRequest('The Client ID should end with .apps.googleusercontent.com. Copy it from Google Auth Platform → Clients.');
  const row = await rowFor(orgId); const old = cfgOf(row);
  if (!client_secret && (!old.client_secret_enc || old.client_id !== client_id)) throw badRequest('Paste the Client secret too.');
  const changed = old.client_id !== client_id || !!client_secret;
  const cfg = { ...old, client_id, client_secret_enc: client_secret ? encryptSecret(client_secret) : old.client_secret_enc, ...(changed ? { refresh_token_enc: null, connected_at: null, last_error: null } : {}) };
  if (row) { tokens.delete(row.id); await db('integrations').where({ id: row.id }).update({ config: toJson(cfg), updated_at: now() }); }
  else await db('integrations').insert({ id: uuid(), org_id: orgId, type: TYPE, config: toJson(cfg), is_active: true, created_at: now() });
  await audit({ orgId, actorId: actor.id, action: 'integration.google_meet_keys_saved', targetType: 'organization', targetId: orgId });
}

/** The Google permission page. The one-time state ties Google's answer to this workspace and this signed-in person. */
export async function connectUrl(orgId, user) {
  const row = await rowFor(orgId); const c = cfgOf(row);
  if (!c.client_id || !c.client_secret_enc) throw badRequest('Save the Client ID and Client secret first.');
  const secret = randomString(40);
  await save(row.id, { state: { hash: sha256(secret), user_id: user.id, exp: Date.now() + 15 * 60000 } });
  const q = new URLSearchParams({ client_id: c.client_id, redirect_uri: redirectUri(), response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent', state: `${row.id}.${secret}` });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

async function tokenCall(c, params) {
  const r = await http.fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.client_id, client_secret: decryptSecret(c.client_secret_enc), ...params }).toString(), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error_description || j.error || `Google error ${r.status}`); e.code = j.error; throw e; }
  return j;
}

/** Google sends the person back here. Returns false when the request is not one we started (nothing is changed). */
export async function finishConnect(user, { state, code, error }) {
  const [id, secret] = String(state || '').split('.');
  const row = id ? await db('integrations').where({ id, type: TYPE }).first() : null;
  const c = cfgOf(row);
  if (!row || !secret || !c.state || c.state.hash !== sha256(secret) || c.state.user_id !== user.id || c.state.exp < Date.now()) return false;
  await save(row.id, { state: null }); // one use only
  try {
    if (error) throw new Error(error === 'access_denied' ? 'You pressed Cancel on the Google page. Press Connect Google again and choose Allow.' : `Google said: ${String(error).slice(0, 100)}`);
    const t = await tokenCall(c, { grant_type: 'authorization_code', code: String(code || ''), redirect_uri: redirectUri() });
    if (t.scope && !t.scope.split(' ').includes(SCOPE)) throw new Error('The permission to create meetings was not ticked. Press Connect Google again and tick it.');
    if (!t.refresh_token) throw new Error('Google did not give lasting access. Press Connect Google again.');
    tokens.set(row.id, { token: t.access_token, exp: Date.now() + (Number(t.expires_in) || 3600) * 1000 });
    await save(row.id, { refresh_token_enc: encryptSecret(t.refresh_token), connected_at: now(), last_error: null });
    await audit({ orgId: row.org_id, actorId: user.id, action: 'integration.google_meet_connected', targetType: 'integration', targetId: row.id });
  } catch (e) {
    await save(row.id, { last_error: e.code === 'invalid_client' ? 'Google did not accept the keys. Check the Client ID and Client secret.' : e.message });
  }
  return true;
}

export async function disconnect(orgId, actor) {
  const row = await rowFor(orgId); if (!row) return;
  const c = cfgOf(row); tokens.delete(row.id);
  await db('integrations').where({ id: row.id }).delete();
  if (c.refresh_token_enc) http.fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: decryptSecret(c.refresh_token_enc) }).toString(), signal: AbortSignal.timeout(10000) }).catch(() => {});
  await audit({ orgId, actorId: actor.id, action: 'integration.google_meet_disconnected', targetType: 'integration', targetId: row.id });
}

/** A new meeting; returns its link (https://meet.google.com/abc-defg-hij). */
export async function createMeeting(orgId) {
  const row = await rowFor(orgId); const c = cfgOf(row);
  if (!c.refresh_token_enc) throw badRequest('Google Meet is not connected yet. An admin can connect it in Integrations.');
  let t = tokens.get(row.id);
  if (!t || t.exp < Date.now() + 60000) {
    try {
      const j = await tokenCall(c, { grant_type: 'refresh_token', refresh_token: decryptSecret(c.refresh_token_enc) });
      t = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 }; tokens.set(row.id, t);
    } catch (e) {
      if (!['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(e.code)) throw badRequest('Google did not answer. Try again in a minute.');
      const why = 'Google access has ended. Press Connect Google again.';
      await save(row.id, { refresh_token_enc: null, last_error: why });
      await connectionAlert(row, c.last_error, 'Google Meet', why);
      throw badRequest(`${why} (Integrations → Google Meet)`);
    }
  }
  let r; let j;
  try {
    r = await http.fetch('https://meet.googleapis.com/v2/spaces', { method: 'POST', headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(15000) });
    j = await r.json().catch(() => ({}));
  } catch { throw badRequest('Google did not answer. Try again in a minute.'); }
  if (!r.ok || !/^https:\/\/meet\.google\.com\//.test(j.meetingUri || '')) {
    if (r.status === 401) tokens.delete(row.id);
    const off = /SERVICE_DISABLED|has not been used|is disabled/i.test(JSON.stringify(j.error || {}));
    const why = off ? 'Google Meet REST API is not turned on. In Google Cloud, search for "Google Meet REST API" and press Enable, then wait a few minutes.' : `Google could not create the meeting: ${String(j.error?.message || `error ${r.status}`).slice(0, 200)}`;
    await save(row.id, { last_error: why });
    throw badRequest(why);
  }
  if (c.last_error) await save(row.id, { last_error: null });
  return j.meetingUri;
}

/** "Friday, 18 December 2026 at 3:00 pm (Sri Lanka time)" in the agent's time zone. */
export function meetingTime(date, timeZone) {
  const f = (o) => new Intl.DateTimeFormat('en-GB', { timeZone, ...o }).format(date);
  const zone = timeZone === 'Asia/Colombo' ? 'Sri Lanka time' : new Intl.DateTimeFormat('en-GB', { timeZone, timeZoneName: 'shortOffset' }).formatToParts(date).find((p) => p.type === 'timeZoneName').value;
  return `${f({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).replace(/^(\w+) /, '$1, ')} at ${f({ hour: 'numeric', minute: '2-digit', hour12: true })} (${zone})`;
}
