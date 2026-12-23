import crypto from 'node:crypto';
import { config } from '../config.js';
import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid, hmacHex, safeEqual } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { footerTransport } from '../lib/email-footer.js';
import { encryptSecret, decryptSecret, resolveHost } from './email.js';
import { recordSesFeedback } from './emailtracking.js';

/**
 * Amazon SES for email campaigns. One SES SMTP login per workspace sends for every domain verified in SES:
 * each campaign still sends from its chosen mailbox address (so replies come back to that mailbox and the Inbox), only the delivery goes through SES.
 * Bounces and complaints come back through Amazon SNS (/api/webhooks/ses/:token): those addresses are never emailed again.
 * Stored as an `integrations` row of type `email_ses`; the SMTP password is encrypted at rest and never returned.
 */
const TYPE = 'email_ses';
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const DOMAIN = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** The domains verified in SES, from "possystem.lk, e-sms.lk" or a list; an address like offers@possystem.lk counts as its domain. */
export function parseDomains(v) {
  const list = (Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/)).map((d) => String(d).trim().toLowerCase().replace(/^.*@/, '').replace(/\.$/, '')).filter(Boolean);
  const bad = list.find((d) => !DOMAIN.test(d));
  if (bad) throw badRequest(`"${bad}" is not a domain. Enter the domains verified in SES, e.g. possystem.lk`);
  return [...new Set(list)].slice(0, 50);
}
/** Is this sender's domain (or a parent domain) verified in SES? */
export const sesCovers = (c, email) => { const d = String(email || '').toLowerCase().split('@')[1] || ''; return !!d && (c.domains || []).some((x) => d === x || d.endsWith(`.${x}`)); };
export const sesHost = (region) => `email-smtp.${region}.amazonaws.com`;

export const testOutbox = []; // tests: emails "sent" through SES
export const http = { fetch: (...a) => fetch(...a) }; // tests replace this (SNS certificates and subscription links)

// ------------------------------------------------------------------ settings
const row = (orgId) => db('integrations').where({ org_id: orgId, type: TYPE }).first();
const sign = (orgId) => hmacHex(config.jwtSecret, `ses-sns:${orgId}`).slice(0, 32);
export const snsUrl = (orgId) => `${config.appUrl}/api/webhooks/ses/${orgId}.${sign(orgId)}`;
function publicSettings(r) {
  if (!r) return { configured: false };
  const { password_enc: p, ...rest } = fromJson(r.config, {});
  return { configured: true, id: r.id, is_active: !!r.is_active, ...rest, host: sesHost(rest.region), has_password: !!p, sns_url: snsUrl(r.org_id) };
}
export const getSesSettings = async (orgId) => publicSettings(await row(orgId));

/** Plain words for what SES answers. */
export function sesFriendly(e) {
  const m = String(e?.response || e?.message || e);
  if (/535|Authentication Credentials Invalid|Invalid login|AUTH/i.test(m)) return 'Amazon SES rejected the SMTP username or password. Use the SMTP credentials from SES → SMTP settings → Create SMTP credentials (not your AWS login or access key), and the same region.';
  if (/not verified/i.test(m)) return `Amazon SES refused: the address is not verified (${m.slice(0, 160)}). Verify the sender's domain in SES → Identities. While your SES account is in the sandbox it also only sends to verified addresses: request production access.`;
  if (/sending paused|account.*(paused|suspended)/i.test(m)) return 'Amazon SES has paused sending for this account (too many bounces or complaints). Check SES → Account dashboard.';
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|Greeting never received|timeout/i.test(m)) return 'Could not reach Amazon SES. Check the region, and that this server may connect out on port 587.';
  return `Amazon SES said: ${m.slice(0, 200)}`;
}

export async function sesTransport(c) {
  if (config.isTest) return footerTransport({ sendMail: async (m) => { if (/sandbox/.test(m.to?.address || m.to)) throw Object.assign(new Error('Message rejected: Email address is not verified. The following identities failed the check in region AP-SOUTH-1: x'), { responseCode: 554, response: '554 Message rejected: Email address is not verified.' }); if (c.username === 'fail') throw Object.assign(new Error('535 Authentication Credentials Invalid'), { responseCode: 535 }); testOutbox.push(m); return { messageId: m.messageId, response: `250 Ok ses-test-${testOutbox.length}` }; }, verify: async () => { if (c.username === 'fail') throw new Error('535 Authentication Credentials Invalid'); return true; } });
  const nodemailer = (await import('nodemailer')).default;
  const host = sesHost(c.region);
  const { address } = await resolveHost(host, 587);
  return footerTransport(nodemailer.createTransport({
    host: address, port: 587, secure: false, requireTLS: true, pool: false,
    auth: { user: c.username, pass: decryptSecret(c.password_enc) || '' },
    tls: { servername: host }, connectionTimeout: 15000, greetingTimeout: 10000, socketTimeout: 30000,
  }));
}

export async function saveSesSettings(orgId, input, actor) {
  const existing = await row(orgId);
  const prev = existing ? fromJson(existing.config, {}) : {};
  const region = String(input.region || '').trim().toLowerCase();
  if (!REGION.test(region)) throw badRequest('Choose the SES region, for example ap-south-1.');
  const c = {
    ...prev, region, username: String(input.username || '').trim(),
    password_enc: input.password ? encryptSecret(input.password) : prev.password_enc,
    config_set: String(input.config_set || '').trim(), use_for_campaigns: input.use_for_campaigns !== false,
    domains: input.domains !== undefined ? parseDomains(input.domains) : prev.domains || [],
  };
  if (!c.domains.length) throw badRequest('Enter the domains you verified in SES (SES → Identities), e.g. possystem.lk. Only mailboxes on these domains send through SES.');
  if (!c.username) throw badRequest('Enter the SES SMTP username.');
  if (!c.password_enc) throw badRequest('Enter the SES SMTP password.');
  if (prev.region && prev.region !== region) c.topic_arn = null; // a new region means a new SNS topic
  try { await (await sesTransport(c)).verify(); } catch (e) { if (e.status) throw e; throw badRequest(sesFriendly(e)); }
  c.verified_at = now(); c.last_error = null;
  if (existing) await db('integrations').where({ id: existing.id }).update({ config: toJson(c), is_active: true, updated_at: now() });
  else await db('integrations').insert({ id: uuid(), org_id: orgId, type: TYPE, website_id: null, config: toJson(c), is_active: true, created_at: now() });
  await audit({ orgId, actorId: actor.id, action: 'integration.email_ses_saved', targetType: 'integration', meta: { region } });
  return getSesSettings(orgId);
}
export async function setSesActive(orgId, active) {
  const r = await row(orgId); if (!r) throw notFound();
  await db('integrations').where({ id: r.id }).update({ is_active: !!active, updated_at: now() });
  return getSesSettings(orgId);
}
export async function deleteSesSettings(orgId, actor) {
  if (!(await db('integrations').where({ org_id: orgId, type: TYPE }).delete())) throw notFound();
  await audit({ orgId, actorId: actor.id, action: 'integration.email_ses_removed', targetType: 'integration' });
}

/** The SES settings campaigns from this address should send through, or null (then they use the mailbox's own server).
 * Only addresses on a domain verified in SES go through it: SES refuses any other sender. Without an address: SES is on at all. */
export async function sesForCampaigns(orgId, fromEmail) {
  const r = await row(orgId);
  if (!r || !r.is_active) return null;
  const c = fromJson(r.config, {});
  if (c.use_for_campaigns === false) return null;
  if (fromEmail !== undefined && !sesCovers(c, fromEmail)) return null;
  return { id: r.id, ...c };
}
export async function recordSesError(id, message) {
  const r = await db('integrations').where({ id }).first(); if (!r) return;
  await db('integrations').where({ id }).update({ config: toJson({ ...fromJson(r.config, {}), last_error: message, last_error_at: now() }) });
}

// ------------------------------------------------------------------ bounces and complaints (Amazon SNS)
const SNS_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/;
const awsUrl = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && SNS_HOST.test(x.hostname) ? x : null; } catch { return null; } };
const certs = new Map();
async function cert(url) {
  if (certs.has(url)) return certs.get(url);
  const res = await http.fetch(url); if (!res.ok) throw new Error(`certificate ${res.status}`);
  const pem = await res.text(); certs.set(url, pem); return pem;
}
/** AWS's SNS message signature (https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html). */
export async function verifySns(m) {
  const certUrl = awsUrl(m.SigningCertURL);
  if (!certUrl || !certUrl.pathname.endsWith('.pem') || !m.Signature) return false;
  const keys = m.Type === 'Notification' ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'] : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  const text = keys.filter((k) => m[k] !== undefined && m[k] !== null).map((k) => `${k}\n${m[k]}\n`).join('');
  try {
    return crypto.verify(m.SignatureVersion === '2' ? 'sha256' : 'sha1', Buffer.from(text, 'utf8'), await cert(certUrl.href), Buffer.from(m.Signature, 'base64'));
  } catch { return false; }
}
const orgOf = (token) => { const [orgId, sig] = String(token || '').split('.'); return orgId && sig && safeEqual(sig, sign(orgId)) ? orgId : null; };

/** One SNS delivery. Returns an HTTP status: 200 handled, 403 refused (SNS retries only on 5xx, so refusals are final). */
export async function handleSns(token, body) {
  const orgId = orgOf(token); if (!orgId) return 403;
  let m; try { m = typeof body === 'string' ? JSON.parse(body) : body; } catch { return 400; }
  if (!m || !m.Type || !(await verifySns(m))) return 403;
  const r = await row(orgId); if (!r) return 403;
  const c = fromJson(r.config, {});
  const region = String(m.TopicArn || '').split(':')[3];
  if (m.Type === 'SubscriptionConfirmation') {
    if (c.topic_arn && c.topic_arn !== m.TopicArn) return 403; // only the topic first connected (remove and save SES again to change it)
    if (c.region && region && region !== c.region) return 403;
    const sub = awsUrl(m.SubscribeURL); if (!sub) return 403;
    const res = await http.fetch(sub.href); if (!res.ok) return 502;
    await db('integrations').where({ id: r.id }).update({ config: toJson({ ...c, topic_arn: m.TopicArn, sns_confirmed_at: now() }) });
    return 200;
  }
  if (m.Type !== 'Notification' || !c.topic_arn || m.TopicArn !== c.topic_arn) return 403;
  let n; try { n = JSON.parse(m.Message); } catch { return 200; }
  const kind = n.notificationType || n.eventType;
  await recordSesFeedback(orgId, n); // the campaign report: delivered / bounced / complained, per email
  const emails = kind === 'Bounce' && n.bounce?.bounceType === 'Permanent' ? (n.bounce.bouncedRecipients || []).map((x) => x.emailAddress)
    : kind === 'Complaint' ? (n.complaint?.complainedRecipients || []).map((x) => x.emailAddress) : [];
  const list = [...new Set(emails.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))].slice(0, 50);
  for (const email of list) {
    await db('contacts').where({ org_id: orgId }).whereRaw('lower(email) = ?', [email]).update({ email_opt_out: true, email_opt_out_at: now() });
  }
  if (list.length) {
    const key = kind === 'Bounce' ? 'bounced_count' : 'complaint_count';
    const fresh = fromJson((await db('integrations').where({ id: r.id }).first()).config, {});
    await db('integrations').where({ id: r.id }).update({ config: toJson({ ...fresh, [key]: (fresh[key] || 0) + list.length }) });
  }
  return 200;
}
