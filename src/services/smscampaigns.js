import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { AppError, badRequest } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { encryptSecret, decryptSecret } from './email.js';
import { buildAudience, normalizeAudience } from './wacampaigns.js';

/**
 * SMS campaigns through the workspace's own e-SMS.lk account (its API v3, Bearer token from the e-SMS.lk dashboard).
 * The account is an `integrations` row of type `esms` (one per workspace); the token is encrypted at rest and never returned.
 * A campaign is one message to the chosen contacts' phone numbers, sent with /sms/bulk; e-SMS.lk charges the credits,
 * splits it into gateway batches and keeps the delivery reports. Numbers that replied STOP on WhatsApp are left out too.
 */
const TYPE = 'esms';
export const API = () => (process.env.ESMS_API_URL || 'https://e-sms.lk/api/v3').replace(/\/$/, '');
export const http = { fetch: (...a) => fetch(...a) }; // replaced in tests
const MAX = 10000; // e-SMS.lk takes at most 10,000 numbers per bulk send

/** Error codes from e-SMS.lk, in words for the dashboard. */
const WORDS = {
  INSUFFICIENT_CREDITS: 'Not enough SMS credits in your e-SMS.lk account. Top up at e-sms.lk and try again.',
  NETWORK_BUSY: 'The SMS network is busy. Please try again in a few minutes.',
  SEND_FAILED: 'e-SMS.lk could not send this campaign. Please try again.',
  ALL_BLOCKED: 'Every number in this list is on your e-SMS.lk blacklist.',
  TOO_MANY: 'Too many numbers: send at most 10,000 at a time.',
};

async function call(token, method, path, body) {
  let res;
  try {
    res = await http.fetch(`${API()}${path}`, { method, headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60000) });
  } catch (e) { throw new AppError(502, 'esms_unreachable', `Could not reach e-SMS.lk: ${e.message}`); }
  const json = await res.json().catch(() => ({}));
  if (res.status === 401) throw new AppError(400, 'esms_token', 'e-SMS.lk did not accept the API token. Create a new token in your e-SMS.lk dashboard and connect again.');
  if (!res.ok || json.status === 'error') {
    const code = json.code || `HTTP_${res.status}`;
    const e = new AppError(400, 'esms_error', WORDS[code] || json.message || `e-SMS.lk error ${res.status}`);
    e.esms = code; throw e;
  }
  return json.data ?? json;
}

async function accountRow(orgId) { return db('integrations').where({ org_id: orgId, type: TYPE }).first(); }
async function token(orgId) {
  const row = await accountRow(orgId);
  const t = row ? decryptSecret(fromJson(row.config, {}).token_enc) : null;
  if (!t) throw badRequest('Connect your e-SMS.lk account first.');
  return t;
}

/** Connect (or replace) the e-SMS.lk account: the token is checked with e-SMS.lk before it is saved. */
export async function connect(orgId, { token: t }, actor) {
  const tok = String(t || '').trim();
  if (tok.length < 10) throw badRequest('Paste the API token from your e-SMS.lk dashboard.');
  const me = await call(tok, 'GET', '/me');
  const cfg = { token_enc: encryptSecret(tok), account_name: me.company || me.name || null, account_email: me.email || null, connected_at: now() };
  const row = await accountRow(orgId);
  if (row) await db('integrations').where({ id: row.id }).update({ config: toJson(cfg), is_active: true, updated_at: now() });
  else await db('integrations').insert({ id: uuid(), org_id: orgId, type: TYPE, config: toJson(cfg), is_active: true, created_at: now(), updated_at: now() });
  await audit({ orgId, actorId: actor?.id, action: 'esms.connected', targetType: 'integration' });
  return status(orgId);
}
export async function disconnect(orgId, actor) {
  await db('integrations').where({ org_id: orgId, type: TYPE }).delete();
  await audit({ orgId, actorId: actor?.id, action: 'esms.disconnected', targetType: 'integration' });
}

/** The account as e-SMS.lk has it now: balance, rate and the sender names that can send. */
export async function status(orgId) {
  const row = await accountRow(orgId);
  if (!row) return { connected: false };
  const c = fromJson(row.config, {});
  const out = { connected: true, account_name: c.account_name, account_email: c.account_email };
  try {
    const tok = decryptSecret(c.token_enc);
    const [bal, senders] = await Promise.all([call(tok, 'GET', '/balance'), call(tok, 'GET', '/senders')]);
    out.balance = Number(bal.remaining_sms_unit ?? 0); out.rate = Number(bal.rate ?? 0); out.currency = bal.currency || 'LKR';
    out.senders = (Array.isArray(senders) ? senders : []).map((s) => ({ sender_id: s.sender_id, status: s.status, active: !!s.active }));
  } catch (e) { out.error = e.message; }
  return out;
}

/** Contacts with a phone number matching the filters (same filters as WhatsApp campaigns), minus the unticked ones. */
export async function audience(orgId, input = {}) {
  const a = normalizeAudience(input);
  return (await buildAudience(orgId, a)).filter((p) => !a.exclude.includes(p.contact_id));
}

/** What the message costs for these numbers (segments, credits, Rs), as e-SMS.lk counts it. */
export async function estimate(orgId, { message, phones = [] }) {
  const d = await call(await token(orgId), 'POST', '/sms/estimate', { message: String(message || ''), recipient: phones.slice(0, MAX).join(',') });
  return { segments: d.segments, encoding: d.encoding || d.type, length: d.length ?? d.characters, single_limit: d.single_limit, recipients: d.recipients, units: d.units, cost: d.cost };
}

/** Send a campaign now. The campaign is kept, sent or failed, with e-SMS.lk's reason. */
export async function send(orgId, input, actor) {
  const name = String(input.name || '').trim().slice(0, 200) || `SMS campaign ${now().slice(0, 10)}`;
  const sender = String(input.sender_id || '').trim();
  const message = String(input.message || '').trim();
  if (!sender) throw badRequest('Choose a sender name.');
  if (!message) throw badRequest('Write the message.');
  if (message.length > 1600) throw badRequest('The message is too long (1,600 characters at most).');
  const aud = normalizeAudience(input);
  const people = await audience(orgId, aud);
  if (!people.length) throw badRequest('No contacts with a phone number match this audience.');
  if (people.length > MAX) throw badRequest(`This audience has ${people.length} numbers. Send at most ${MAX} at a time: narrow the filters.`);
  const row = { id: uuid(), org_id: orgId, name, sender_id: sender, message, audience: toJson({ ...aud, exclude: aud.exclude.slice(0, 5000) }), total_count: people.length, created_by: actor?.id || null, created_at: now() };
  try {
    const d = await call(await token(orgId), 'POST', '/sms/bulk', { name, sender_id: sender, message, recipients: people.map((p) => p.phone) });
    Object.assign(row, { status: 'sent', esms_uid: d.uid || d.campaign_uid || null, units: d.units ?? null, cost: d.cost ?? null, total_count: d.contacts ?? d.recipients ?? people.length, error: d.note || null });
  } catch (e) {
    Object.assign(row, { status: 'failed', error: String(e.message).slice(0, 500) });
    await db('sms_campaigns').insert(row);
    throw e;
  }
  await db('sms_campaigns').insert(row);
  await audit({ orgId, actorId: actor?.id, action: 'sms_campaign.sent', targetType: 'sms_campaign', targetId: row.id, meta: { recipients: row.total_count } });
  return { ...row, audience: fromJson(row.audience, {}) };
}

export async function list(orgId) {
  return (await db('sms_campaigns').where({ org_id: orgId }).orderBy('created_at', 'desc').limit(200)).map((c) => ({ ...c, audience: fromJson(c.audience, {}), cost: c.cost === null ? null : Number(c.cost) }));
}
