import crypto from 'node:crypto';
import { addEmailFooter } from '../lib/email-footer.js';
import dns from 'node:dns/promises';
import net from 'node:net';
import { config } from '../config.js';
import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { bus } from '../lib/bus.js';
import { escapeHtml as h } from '../lib/mailer.js';
import * as presence from './presence.js';

/**
 * Workspace email (SMTP): each workspace can send from its own mailbox (e.g. a cPanel account).
 *  - Agent replies are emailed to visitors who have left the website (batched per conversation).
 *  - Optional chat transcript when a conversation is resolved.
 *  - Team alerts (new offline messages) are sent from the workspace mailbox.
 * Stored as an `integrations` row of type `email_smtp`; the password is encrypted at rest and never returned.
 */
const TYPE = 'email_smtp';
const PROD_PORTS = [25, 465, 587, 2525, 993, 143];

// ------------------------------------------------------------------ secrets (AES-256-GCM)
const key = () => crypto.createHash('sha256').update(`${process.env.SECRETS_KEY || config.jwtSecret}:workspace-secrets`).digest();
export function encryptSecret(plain) {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${data.toString('base64')}`;
}
export function decryptSecret(enc) {
  const [v, iv, tag, data] = String(enc || '').split(':'); if (v !== 'v1') return null;
  try { const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64')); d.setAuthTag(Buffer.from(tag, 'base64')); return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8'); } catch { return null; }
}

// ------------------------------------------------------------------ safety: only real, public mail servers in production
export const privateIp = (ip) => {
  if (net.isIPv4(ip)) { const [a, b] = ip.split('.').map(Number); return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224; }
  const x = ip.toLowerCase(); return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80') || x.startsWith('::ffff:') && privateIp(x.slice(7));
};
export async function resolveHost(host, port) {
  if (!config.isProd) return { address: host };
  if (!PROD_PORTS.includes(port)) throw badRequest(`Use a standard mail port: ${PROD_PORTS.join(', ')}.`);
  let addrs; try { addrs = await dns.lookup(host, { all: true }); } catch { throw badRequest(`The mail server "${host}" could not be found. Check the SMTP host name.`); }
  const ok = addrs.find((a) => !privateIp(a.address));
  if (!ok || addrs.some((a) => privateIp(a.address))) throw badRequest('That mail server address is not allowed.');
  return { address: ok.address }; // connect to the checked IP (prevents DNS rebinding); TLS still verifies the host name
}

// ------------------------------------------------------------------ settings
const row = (orgId) => db('integrations').where({ org_id: orgId, type: TYPE }).first();
const publicSettings = (r) => {
  if (!r) return { configured: false };
  const c = fromJson(r.config, {});
  const { password_enc: _p, ...rest } = c;
  return { configured: true, id: r.id, is_active: !!r.is_active, ...rest, has_password: !!_p };
};
export const getEmailSettings = async (orgId) => publicSettings(await row(orgId));

/** Helpful messages for the errors people hit with cPanel mailboxes. */
export function friendly(e) {
  const m = String(e?.message || e);
  if (/Invalid login|authentication failed|535|AUTH/i.test(m)) return 'The mail server rejected the username or password. Use the full email address as the username and the mailbox password from cPanel → Email Accounts.';
  if (/altnames|certificate|self[- ]signed|CERT_/i.test(m)) return 'The server\'s SSL certificate does not match this host name. Use your server\'s host name (cPanel → Email Accounts → Connect Devices shows it), or tick "Allow server certificates that don\'t match".';
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|Greeting never received|timeout/i.test(m)) return 'Could not reach the mail server. Check the host name and port (465 with SSL, or 587 with STARTTLS). Some hosts block outgoing mail ports — ask your host to allow them.';
  if (/wrong version number|ssl3_get_record|EPROTO/i.test(m)) return 'SSL setting does not match the port. Use port 465 with "SSL/TLS", or port 587 with "STARTTLS".';
  return `The mail server said: ${m.slice(0, 200)}`;
}

async function transportFor(c) {
  const nodemailer = (await import('nodemailer')).default;
  const pass = decryptSecret(c.password_enc);
  const port = Number(c.port);
  const { address } = await resolveHost(c.host, port);
  return nodemailer.createTransport({
    host: address, port, secure: c.security === 'ssl', requireTLS: c.security === 'starttls', ignoreTLS: c.security === 'none',
    auth: c.username ? { user: c.username, pass: pass || '' } : undefined,
    tls: { servername: c.host, rejectUnauthorized: !c.allow_invalid_cert },
    name: c.from_email?.split('@')[1] || undefined,
    connectionTimeout: 15000, greetingTimeout: 10000, socketTimeout: 30000,
  });
}

export async function saveEmailSettings(orgId, input, actor) {
  const existing = await row(orgId);
  const prev = existing ? fromJson(existing.config, {}) : {};
  const c = {
    host: input.host.trim(), port: input.port, security: input.security, username: input.username?.trim() || '',
    password_enc: input.password ? encryptSecret(input.password) : prev.password_enc,
    from_name: input.from_name?.trim() || '', from_email: input.from_email.trim().toLowerCase(), reply_to: input.reply_to?.trim().toLowerCase() || '',
    allow_invalid_cert: !!input.allow_invalid_cert,
    email_visitors: input.email_visitors !== false, send_transcripts: !!input.send_transcripts, notify_team: input.notify_team !== false,
  };
  if (c.username && !c.password_enc) throw badRequest('Enter the mailbox password.');
  // Check the connection and login before saving, so mistakes show up immediately.
  try { await (await transportFor(c)).verify(); } catch (e) { if (e.status) throw e; throw badRequest(friendly(e)); }
  c.verified_at = now(); c.last_error = null;
  if (existing) await db('integrations').where({ id: existing.id }).update({ config: toJson(c), is_active: true, updated_at: now() });
  else await db('integrations').insert({ id: uuid(), org_id: orgId, type: TYPE, website_id: null, config: toJson(c), is_active: true, created_at: now() });
  await audit({ orgId, actorId: actor.id, action: 'integration.email_smtp_saved', targetType: 'integration', meta: { host: c.host, from: c.from_email } });
  return getEmailSettings(orgId);
}

export async function setEmailActive(orgId, active) {
  const r = await row(orgId); if (!r) throw notFound();
  await db('integrations').where({ id: r.id }).update({ is_active: !!active, updated_at: now() });
  return getEmailSettings(orgId);
}
export async function deleteEmailSettings(orgId, actor) {
  const n = await db('integrations').where({ org_id: orgId, type: TYPE }).delete();
  if (!n) throw notFound();
  await audit({ orgId, actorId: actor.id, action: 'integration.email_smtp_removed', targetType: 'integration' });
}

// ------------------------------------------------------------------ sending
async function activeConfig(orgId) {
  const r = await row(orgId);
  return r && r.is_active ? { id: r.id, c: fromJson(r.config, {}) } : null;
}
async function recordError(id, e) {
  const r = await db('integrations').where({ id }).first(); if (!r) return;
  await db('integrations').where({ id }).update({ config: toJson({ ...fromJson(r.config, {}), last_error: friendly(e), last_error_at: now() }) });
}

/** Sends from the workspace mailbox. Returns false when the workspace has no active SMTP settings. */
export async function sendOrgMail(orgId, { to, subject, text, html, replyTo }) {
  const s = await activeConfig(orgId); if (!s) return false;
  const { c } = s;
  try {
    await (await transportFor(c)).sendMail(addEmailFooter({
      from: c.from_name ? { name: c.from_name, address: c.from_email } : c.from_email,
      to, subject, text, html, replyTo: replyTo || c.reply_to || undefined,
    }));
    if (c.last_error) await db('integrations').where({ id: s.id }).update({ config: toJson({ ...c, last_error: null }) });
    return true;
  } catch (e) { await recordError(s.id, e); throw Object.assign(new Error(friendly(e)), { cause: e }); }
}
/** Is SMTP active for this workspace, and is this kind of email switched on? (transcripts are opt-in, the rest opt-out) */
export async function orgMailEnabled(orgId, flag) {
  const s = await activeConfig(orgId); if (!s) return false;
  if (flag === 'send_transcripts') return !!s.c.send_transcripts;
  return !flag || s.c[flag] !== false;
}

export async function sendTestEmail(orgId, to) {
  if (!await activeConfig(orgId)) throw badRequest('Save your SMTP settings first.');
  try {
    await sendOrgMail(orgId, { to, subject: '✅ Test email from your live chat', text: 'Your mailbox is connected. Replies to visitors and chat transcripts will be sent from this address.', html: layout('#4f46e5', 'Your mailbox is connected ✅', '<p>Replies to visitors and chat transcripts will now be sent from this address.</p>') });
  } catch (e) { throw badRequest(e.message); }
}

// ------------------------------------------------------------------ email templates
function layout(color, title, body, { button } = {}) {
  return `<!doctype html><html><body style="margin:0;background:#f4f6fb;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#0f172a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6fb;padding:28px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 18px rgba(15,23,42,.08)">
<tr><td style="background:${color};padding:22px 26px;color:#ffffff;font-size:18px;font-weight:700">${title}</td></tr>
<tr><td style="padding:24px 26px;font-size:15px;line-height:1.55">${body}
${button ? `<p style="margin:26px 0 6px"><a href="${h(button.url)}" style="background:${color};color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600;display:inline-block">${h(button.label)}</a></p>` : ''}
</td></tr></table></td></tr></table></body></html>`;
}
const bubble = (m, site) => {
  const who = m.sender_type === 'visitor' ? 'You' : m.sender_type === 'bot' ? 'Assistant' : (m.sender_name || m.user_name || site).split(/\s+/)[0];
  const mine = m.sender_type === 'visitor';
  return `<div style="margin:0 0 12px;${mine ? 'text-align:right' : ''}"><div style="font-size:12px;color:#64748b;margin-bottom:3px">${h(who)} · ${h(new Date(m.created_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }))}</div>
<div style="display:inline-block;text-align:left;max-width:85%;padding:10px 14px;border-radius:14px;background:${mine ? '#eef2ff' : '#f1f5f9'};white-space:pre-wrap">${h(m.body)}</div></div>`;
};
async function context(conversationId) {
  const conv = await db('conversations').where({ id: conversationId }).first(); if (!conv) return null;
  const [visitor, website] = await Promise.all([
    conv.visitor_id ? db('visitors').where({ id: conv.visitor_id }).first() : null,
    db('websites').where({ id: conv.website_id }).first(),
  ]);
  const color = /^#[0-9a-f]{6}$/i.test(fromJson(website?.widget_config, {}).brand_color || '') ? fromJson(website.widget_config, {}).brand_color : '#4f46e5';
  return { conv, visitor, website, color };
}
const withUserNames = (q) => q.leftJoin('users as u', 'u.id', 'm.sender_id').select('m.*', 'u.name as user_name');

/** Email the agent replies a visitor has not seen (they left the website). */
export async function emailPendingReplies(conversationId) {
  const x = await context(conversationId); if (!x || !x.visitor?.email) return false;
  const { conv, visitor, website, color } = x;
  if (!await orgMailEnabled(conv.org_id, 'email_visitors')) return false;
  if (presence.isVisitorOnline(conv.website_id, visitor.id)) { await db('conversations').where({ id: conv.id }).update({ visitor_emailed_at: now() }); return false; } // they saw it in the widget
  let q = withUserNames(db('messages as m')).where({ 'm.conversation_id': conv.id, 'm.sender_type': 'agent', 'm.is_internal_note': false }).orderBy('m.created_at');
  if (conv.visitor_emailed_at) q = q.where('m.created_at', '>', conv.visitor_emailed_at);
  const replies = (await q).slice(-10); if (!replies.length) return false;
  const lastVisitor = await db('messages').where({ conversation_id: conv.id, sender_type: 'visitor' }).orderBy('created_at', 'desc').first();
  const site = website?.name || 'our website';
  const agent = (replies.at(-1).sender_name || replies.at(-1).user_name || '').split(/\s+/)[0];
  const body = `<p>Hi ${h((visitor.name || '').split(/\s+/)[0] || 'there')},</p><p>${agent ? `${h(agent)} from ` : ''}<b>${h(site)}</b> replied to your message:</p>
${lastVisitor ? bubble(lastVisitor, site) : ''}${replies.map((m) => bubble(m, site)).join('')}
<p style="color:#64748b;font-size:13px">You can reply to this email, or continue the chat on our website.</p>`;
  await sendOrgMail(conv.org_id, {
    to: visitor.email, subject: `${agent ? `${agent} replied` : 'New reply'} — ${site}`,
    text: `${agent || site} replied:\n\n${replies.map((m) => m.body).join('\n\n')}\n\n— ${site}${website?.url ? `\n${website.url}` : ''}`,
    html: layout(color, `💬 New reply from ${h(site)}`, body, { button: website?.url ? { url: website.url, label: 'Continue the chat' } : null }),
  });
  await db('conversations').where({ id: conv.id }).update({ visitor_emailed_at: now() });
  return true;
}

/** Full conversation transcript when the chat is resolved. */
export async function emailTranscript(conversationId) {
  const x = await context(conversationId); if (!x || !x.visitor?.email) return false;
  const { conv, visitor, website, color } = x;
  if (conv.status !== 'closed' || (conv.transcript_emailed_at && conv.transcript_emailed_at >= (conv.closed_at || ''))) return false;
  if (!await orgMailEnabled(conv.org_id, 'send_transcripts')) return false;
  const msgs = await withUserNames(db('messages as m')).where({ 'm.conversation_id': conv.id, 'm.is_internal_note': false }).whereIn('m.sender_type', ['visitor', 'agent', 'bot']).orderBy('m.created_at').limit(300);
  if (!msgs.length) return false;
  const site = website?.name || 'our website';
  await sendOrgMail(conv.org_id, {
    to: visitor.email, subject: `Your chat with ${site}`,
    text: msgs.map((m) => `${m.sender_type === 'visitor' ? 'You' : m.sender_name || m.user_name || site}: ${m.body}`).join('\n\n'),
    html: layout(color, `📝 Your chat with ${h(site)}`, `<p>Hi ${h((visitor.name || '').split(/\s+/)[0] || 'there')}, here is a copy of your conversation. Thank you for contacting us!</p>${msgs.map((m) => bubble(m, site)).join('')}`,
      { button: website?.url ? { url: website.url, label: `Visit ${site}` } : null }),
  });
  await db('conversations').where({ id: conv.id }).update({ transcript_emailed_at: now() });
  return true;
}

// ------------------------------------------------------------------ wiring
const timers = new Map();
const pending = new Set();
export const emailIdle = async () => { while (timers.size || pending.size) await new Promise((r) => setTimeout(r, 20)); };
function later(key, ms, fn) {
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => {
    timers.delete(key);
    const p = fn().catch((e) => console.error('[email]', e.message)); pending.add(p); p.finally(() => pending.delete(p));
  }, ms));
}
let wired = false;
export function initEmail() {
  if (wired) return; wired = true;
  const delay = config.isTest ? 20 : Number(process.env.EMAIL_REPLY_DELAY_MS || 60000); // wait a little so several quick replies go in one email
  bus.on('message.created', ({ conversation, message }) => {
    if (conversation.mailbox_id || conversation.whatsapp_id || conversation.meta_id) return; // email/WhatsApp conversations reply on their own channel; email-channel conversations reply through their own mailbox (emailinbox.js)
    if (message.sender_type === 'agent' && !message.is_internal_note && conversation.visitor_id) later(`r:${conversation.id}`, delay, () => emailPendingReplies(conversation.id));
  });
  bus.on('conversation.updated', ({ conversation }) => {
    if (conversation.status === 'closed' && !conversation.mailbox_id && !conversation.whatsapp_id && !conversation.meta_id) later(`t:${conversation.id}`, config.isTest ? 20 : 5000, () => emailTranscript(conversation.id));
  });
}
