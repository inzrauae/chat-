import crypto from 'node:crypto';
import { footerTransport, footerFor } from '../lib/email-footer.js';
import { config } from '../config.js';
import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { bus } from '../lib/bus.js';
import { encryptSecret, decryptSecret, resolveHost, friendly } from './email.js';
import { publicMessage, postMessage, updateVisitorIdentity } from './chat.js';
import { assertCanAdd } from './entitlements.js';
import { newWidgetKey } from './orgs.js';
import { connectionAlert } from './notifications.js';

/**
 * Email inbox channel. Each connected mailbox (an `integrations` row of type `email_inbox`) is checked
 * over IMAP; new emails become conversations in the shared team inbox. When any agent replies (from the
 * dashboard or Telegram), the reply is sent from that mailbox over SMTP as a properly threaded email
 * and a copy is saved in the mailbox's Sent folder. Emails are read with PEEK, so their unread state
 * in webmail is not changed. The password is encrypted at rest and never returned.
 */
const TYPE = 'email_inbox';
const POLL_MS = Math.max(15, Number(process.env.MAIL_POLL_SECONDS || 60)) * 1000;

/** Emails "sent" while running tests (no real SMTP). */
export const testOutbox = [];
export const testHooks = { fail: null }; // tests: (mail) => an error to throw, or nothing

// ------------------------------------------------------------------ settings
const publicMailbox = (r) => {
  const c = fromJson(r.config, {});
  const { password_enc: pw, ...rest } = c;
  return { id: r.id, is_active: !!r.is_active, website_id: r.website_id, created_at: r.created_at, ...rest, has_password: !!pw };
};
export async function listMailboxes(orgId) {
  const rows = await db('integrations').where({ org_id: orgId, type: TYPE }).orderBy('created_at');
  const sites = Object.fromEntries((await db('websites').where({ org_id: orgId }).select('id', 'name')).map((w) => [w.id, w.name]));
  return rows.map((r) => ({ ...publicMailbox(r), website_name: sites[r.website_id] || null }));
}
async function mailboxRow(orgId, id) {
  const r = await db('integrations').where({ org_id: orgId, type: TYPE, id }).first();
  if (!r) throw notFound('Mailbox not found');
  return r;
}

/** Use the website whose address matches the email domain, or create one so conversations have a home. */
async function websiteForDomain(orgId, domain) {
  const sites = await db('websites').where({ org_id: orgId });
  const match = sites.find((w) => { try { return new URL(w.url).hostname.replace(/^www\./, '') === domain; } catch { return false; } });
  if (match) return match.id;
  await assertCanAdd(orgId, 'max_websites', sites.length);
  const business = await db('businesses').where({ org_id: orgId }).orderBy('created_at').first();
  if (!business) throw badRequest('Create a business first');
  const id = uuid();
  await db('websites').insert({ id, org_id: orgId, business_id: business.id, name: domain, url: `https://${domain}`, platform: 'custom', widget_key: newWidgetKey(),
    widget_config: toJson({}), allowed_origins: toJson([]), created_at: now() });
  return id;
}

async function imapClient(c, extra = {}) {
  const { ImapFlow } = await import('imapflow');
  const port = Number(c.imap_port);
  const { address } = await resolveHost(c.imap_host, port);
  return new ImapFlow({
    host: address, port, secure: port === 993, logger: false, emitLogs: false,
    auth: { user: c.username, pass: decryptSecret(c.password_enc) || '' },
    tls: { servername: c.imap_host, rejectUnauthorized: !c.allow_invalid_cert },
    connectionTimeout: 20000, greetingTimeout: 15000, socketTimeout: 60000,
    ...extra,
  });
}
export async function smtpTransport(c) {
  if (config.isTest) return footerTransport({ sendMail: async (m) => { const err = testHooks.fail?.(m); if (err) throw err; testOutbox.push(m); return { messageId: m.messageId }; }, verify: async () => true });
  const nodemailer = (await import('nodemailer')).default;
  const port = Number(c.smtp_port);
  const { address } = await resolveHost(c.smtp_host, port);
  return footerTransport(nodemailer.createTransport({
    host: address, port, secure: port === 465, requireTLS: port === 587,
    auth: { user: c.username, pass: decryptSecret(c.password_enc) || '' },
    tls: { servername: c.smtp_host, rejectUnauthorized: !c.allow_invalid_cert },
    name: c.email.split('@')[1], connectionTimeout: 15000, greetingTimeout: 10000, socketTimeout: 30000,
  }));
}

/** Log in to IMAP and SMTP, then set the starting point for importing mail. */
async function verifyAndStart(c, importDays) {
  if (config.isTest) { c.last_uid = c.last_uid || 0; return; }
  try { await (await smtpTransport(c)).verify(); } catch (e) { if (e.status) throw e; throw badRequest(`Outgoing mail (SMTP): ${friendly(e)}`); }
  const client = await imapClient(c);
  try {
    await client.connect();
  } catch (e) {
    if (e.status) throw e;
    const m = String(e?.responseText || e?.message || e);
    throw badRequest(/auth|login|credentials/i.test(m) ? 'Incoming mail (IMAP): the server rejected the username or password.' : `Incoming mail (IMAP): ${friendly(e)}`);
  }
  try {
    const box = await client.mailboxOpen('INBOX', { readOnly: true });
    const validity = String(box.uidValidity);
    if (c.uidvalidity === validity && c.last_uid != null) return; // unchanged mailbox: keep position
    c.uidvalidity = validity;
    c.last_uid = Math.max(0, Number(box.uidNext || 1) - 1); // default: only mail that arrives from now on
    if (importDays > 0) {
      const uids = await client.search({ since: new Date(Date.now() - importDays * 86400000) }, { uid: true });
      if (uids?.length) c.last_uid = Math.min(...uids) - 1;
    }
  } finally { await client.logout().catch(() => {}); }
}

export async function saveMailbox(orgId, input, actor, id = null) {
  const existing = id ? await mailboxRow(orgId, id) : null;
  const prev = existing ? fromJson(existing.config, {}) : {};
  const email = input.email.trim().toLowerCase();
  const domain = email.split('@')[1];
  if (!existing && await db('integrations').where({ org_id: orgId, type: TYPE }).where('config', 'like', `%"email":"${email}"%`).first()) throw badRequest('This mailbox is already connected.');
  const c = {
    ...prev,
    email, display_name: input.display_name?.trim() || prev.display_name || '',
    username: input.username?.trim() || email,
    password_enc: input.password ? encryptSecret(input.password) : prev.password_enc,
    imap_host: input.imap_host?.trim() || prev.imap_host || `mail.${domain}`, imap_port: Number(input.imap_port || prev.imap_port || 993),
    smtp_host: input.smtp_host?.trim() || prev.smtp_host || `mail.${domain}`, smtp_port: Number(input.smtp_port || prev.smtp_port || 465),
    allow_invalid_cert: input.allow_invalid_cert ?? !!prev.allow_invalid_cert,
  };
  if (!c.password_enc) throw badRequest('Enter the mailbox password.');
  if (prev.email && prev.email !== email) { c.uidvalidity = null; c.last_uid = null; }
  await verifyAndStart(c, Number(input.import_days || 0));
  c.verified_at = now(); c.last_error = null;
  const websiteId = input.website_id || existing?.website_id || await websiteForDomain(orgId, domain);
  const row = { config: toJson(c), website_id: websiteId, is_active: true, updated_at: now() };
  if (existing) await db('integrations').where({ id: existing.id }).update(row);
  else { id = uuid(); await db('integrations').insert({ id, org_id: orgId, type: TYPE, ...row, created_at: now() }); }
  await audit({ orgId, actorId: actor.id, action: 'integration.email_inbox_saved', targetType: 'integration', targetId: id, meta: { email } });
  if (!config.isTest) pollMailbox(id).catch(() => {});
  resync();
  return publicMailbox(await db('integrations').where({ id }).first());
}
/**
 * Re-read the last `days` of an already connected mailbox: moves its position back so the next check imports
 * those emails. Already imported emails are skipped (matched by Message-ID). Returns how many emails are in range.
 */
export async function rewindMailbox(id, days) {
  const row = await db('integrations').where({ id, type: TYPE }).first();
  if (!row) throw badRequest('Mailbox not found');
  const c = fromJson(row.config, {});
  const client = await imapClient(c);
  try {
    await client.connect();
    const box = await client.mailboxOpen('INBOX', { readOnly: true });
    const uids = await client.search({ since: new Date(Date.now() - Number(days) * 86400000) }, { uid: true });
    if (!uids?.length) return 0;
    const start = Math.min(...uids) - 1;
    await saveConfig(id, { uidvalidity: String(box.uidValidity), last_uid: Math.min(start, Number(c.last_uid ?? start)) });
    return uids.length;
  } finally { await client.logout().catch(() => {}); }
}
export async function setMailboxActive(orgId, id, active) {
  await mailboxRow(orgId, id);
  await db('integrations').where({ id }).update({ is_active: !!active, updated_at: now() });
  resync();
  return publicMailbox(await db('integrations').where({ id }).first());
}
export async function deleteMailbox(orgId, id, actor) {
  await mailboxRow(orgId, id);
  await db('integrations').where({ id }).delete();
  await db('conversations').where({ org_id: orgId, mailbox_id: id }).update({ mailbox_id: null });
  resync();
  await audit({ orgId, actorId: actor.id, action: 'integration.email_inbox_removed', targetType: 'integration', targetId: id });
}
async function saveConfig(id, patch) {
  const r = await db('integrations').where({ id }).first(); if (!r) return;
  await db('integrations').where({ id }).update({ config: toJson({ ...fromJson(r.config, {}), ...patch }) });
}

// ------------------------------------------------------------------ incoming mail
const addr = (v) => String(v || '').trim().toLowerCase();
const htmlToText = (html) => String(html || '').replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h\d)>/gi, '\n')
  .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** The new part of an email: drops the quoted history and signatures' "-- " block. */
export function newText(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^On .{4,200}wrote:\s*$/.test(l) || (/^On .{4,200}$/.test(l) && /wrote:\s*$/.test(lines[i + 1] || ''))) break; // Gmail / Apple Mail
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(l) || /^_{10,}\s*$/.test(l)) break; // Outlook
    if (/^From:\s.+/.test(l) && /^(Sent|Date):\s/.test(lines[i + 1] || '')) break;
    if (/^-- ?$/.test(l)) break; // signature separator
    if (/^>/.test(l)) continue;
    out.push(l);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Website contact forms (WordPress, Contact Form 7, custom PHP…) send "From: no-reply@site" with the customer in Reply-To.
const FORM_SENDER = /^(no-?reply|do-?not-?reply|wordpress|wp|forms?|website|webmaster)@/i;
/** The real person behind an email: the Reply-To customer for website form notifications, otherwise From. */
function senderOf(p) {
  const from = p.from?.value?.[0];
  const reply = (p.replyTo?.value || []).find((x) => x?.address);
  if (reply && FORM_SENDER.test(addr(from?.address)) && addr(reply.address) !== addr(from?.address)) return reply;
  return from;
}
function isAutomated(p, mailboxEmail) {
  const from = addr(senderOf(p)?.address);
  if (!from || from === mailboxEmail) return true;
  if (/^(mailer-daemon|postmaster|no-?reply|do-?not-?reply)@/i.test(from)) return true;
  const h = (k) => String(p.headers?.get?.(k) ?? '').toLowerCase();
  if (h('auto-submitted') && h('auto-submitted') !== 'no') return true;
  if (['bulk', 'junk', 'list', 'auto_reply'].includes(h('precedence'))) return true;
  if (h('x-autoreply') || h('x-autorespond') || h('list-unsubscribe') || h('list-id')) return true;
  return false;
}

/** Turn one parsed email into a conversation message. Returns the message, or null when skipped. */
export async function ingestEmail(mailbox, parsed) {
  const c = fromJson(mailbox.config, {});
  if (isAutomated(parsed, c.email)) return null;
  const fromAddr = senderOf(parsed);
  const email = addr(fromAddr.address);
  const name = String(fromAddr.name || '').trim().slice(0, 200) || null;
  const messageId = String(parsed.messageId || `<${crypto.createHash('sha256').update(`${email}|${parsed.subject}|${parsed.date}`).digest('hex')}@generated>`).slice(0, 255);
  if (await db('messages').where({ org_id: mailbox.org_id, email_message_id: messageId }).first()) return null; // already imported

  const website = await db('websites').where({ id: mailbox.website_id }).first();
  if (!website) return null;
  const subject = String(parsed.subject || '(no subject)').trim().slice(0, 300);
  let body = newText(parsed.text || htmlToText(parsed.html)) || String(parsed.text || htmlToText(parsed.html)).trim();
  const files = (parsed.attachments || []).filter((a) => a.contentDisposition !== 'inline').map((a) => `📎 ${a.filename || 'attachment'} (${Math.max(1, Math.round((a.size || 0) / 1024))} KB)`);
  if (files.length) body = `${body}\n\n${files.join('\n')}\n(Open the email in webmail to download attachments.)`.trim();
  body = (body || '(empty email)').slice(0, 10000);

  // Visitor + CRM contact for the sender.
  let visitor = await db('visitors').where({ website_id: website.id, email }).orderBy('created_at').first();
  if (!visitor) {
    visitor = { id: uuid(), org_id: website.org_id, website_id: website.id, token_hash: crypto.randomBytes(32).toString('hex'), name, email, page_views: 0, visits: 0, last_seen_at: now(), created_at: now() };
    await db('visitors').insert(visitor);
  }
  visitor = await updateVisitorIdentity(visitor, { email, name: name || visitor.name });

  // Thread: a reply to an email we know → same conversation; otherwise the sender's open email conversation; otherwise a new one.
  const refs = [parsed.inReplyTo, ...(Array.isArray(parsed.references) ? parsed.references : parsed.references ? [parsed.references] : [])].filter(Boolean).map(String);
  let conv = null;
  if (refs.length) {
    conv = await db('conversations as c').join('messages as m', 'm.conversation_id', 'c.id')
      .where({ 'c.org_id': mailbox.org_id, 'c.mailbox_id': mailbox.id }).whereIn('m.email_message_id', refs).select('c.*').first();
  }
  if (!conv) conv = await db('conversations').where({ org_id: mailbox.org_id, mailbox_id: mailbox.id, visitor_id: visitor.id }).whereIn('status', ['open', 'pending']).orderBy('created_at', 'desc').first();
  let created = false;
  if (!conv) {
    conv = { id: uuid(), org_id: mailbox.org_id, website_id: website.id, visitor_id: visitor.id, contact_id: visitor.contact_id, department_id: website.department_id, mailbox_id: mailbox.id,
      assigned_user_id: null, status: 'open', channel: 'email', bot_active: false, subject, tags: toJson([]), last_message_at: now(), created_at: now() };
    await db('conversations').insert(conv);
    created = true;
  }
  const msg = { id: uuid(), org_id: mailbox.org_id, conversation_id: conv.id, sender_type: 'visitor', sender_id: visitor.id, sender_name: name, body, attachments: toJson([]),
    email_message_id: messageId, created_at: now() };
  await db('messages').insert(msg);
  await db('conversations').where({ id: conv.id }).update({ last_message_at: now(), status: 'open', closed_at: null });
  const fresh = await db('conversations').where({ id: conv.id }).first();
  if (created) bus.emit('conversation.created', { orgId: mailbox.org_id, conversation: fresh });
  bus.emit('message.created', { orgId: mailbox.org_id, conversation: fresh, message: publicMessage(msg) });
  // No phone/browser push for emails: only website chats make a sound. Emails wait quietly in the 📧 Email tab.
  return msg;
}

const running = new Set();
/** Fetch new mail for one mailbox. */
const again = new Set(); // a new-mail signal arrived while a check was running → check once more
export async function pollMailbox(id) {
  if (running.has(id)) { again.add(id); return 0; }
  running.add(id);
  let client; let imported = 0; let row; let c;
  try {
    row = await db('integrations').where({ id, type: TYPE }).first();
    if (!row || !row.is_active) return 0;
    c = fromJson(row.config, {});
    const { simpleParser } = await import('mailparser');
    client = await imapClient(c);
    await client.connect();
    const box = await client.mailboxOpen('INBOX', { readOnly: true });
    let last = Number(c.last_uid || 0);
    if (String(box.uidValidity) !== String(c.uidvalidity)) { last = Math.max(0, Number(box.uidNext || 1) - 1); await saveConfig(id, { uidvalidity: String(box.uidValidity), last_uid: last }); }
    if (Number(box.uidNext || 0) - 1 > last) {
      const items = [];
      for await (const m of client.fetch(`${last + 1}:*`, { uid: true, source: true }, { uid: true })) if (m.uid > last) items.push(m);
      items.sort((a, b) => a.uid - b.uid);
      for (const m of items.slice(0, 200)) {
        try { if (await ingestEmail(row, await simpleParser(m.source))) imported += 1; } catch (e) { console.error(`[mail] ${c.email} uid ${m.uid}:`, e.message); }
        last = m.uid;
        await saveConfig(id, { last_uid: last });
      }
    }
    await saveConfig(id, { last_checked_at: now(), last_error: null });
    if (imported) console.log(`[mail] ${c.email}: ${imported} new email(s)`);
  } catch (e) {
    const m = String(e?.responseText || e?.message || e);
    const login = /auth|login|credentials/i.test(m);
    await saveConfig(id, { last_checked_at: now(), last_error: login ? 'The mail server rejected the username or password.' : friendly(e), last_error_at: now() });
    if (login) await connectionAlert(row, c?.last_error, `Email ${c?.email || ''}`.trim(), 'The mail server rejected the username or password.'); // short network blips are not reported
  } finally {
    running.delete(id);
    if (client) await client.logout().catch(() => {});
    if (again.delete(id)) setImmediate(() => pollMailbox(id).catch(() => {}));
  }
  return imported;
}

// ------------------------------------------------------------------ instant delivery (IMAP IDLE)
// One open connection per mailbox; the mail server tells us the moment a new email arrives,
// and we fetch it right away. The periodic check stays as a safety net.
const watchers = new Map(); // integration id → { key, stopped, client, retry, fails }
const watchKey = (c) => [c.email, c.username, c.imap_host, c.imap_port, c.password_enc, c.allow_invalid_cert].join('|');

function stopWatcher(id) {
  const w = watchers.get(id); if (!w) return;
  w.stopped = true; clearTimeout(w.retry); clearTimeout(w.debounce);
  if (w.client) w.client.logout().catch(() => {});
  watchers.delete(id);
}
function startWatcher(id, c) {
  const w = { key: watchKey(c), stopped: false, client: null, retry: null, debounce: null, fails: 0 };
  watchers.set(id, w);
  const retryLater = () => {
    if (w.stopped) return;
    clearTimeout(w.retry);
    w.fails += 1;
    w.retry = setTimeout(connect, Math.min(300000, 5000 * 2 ** Math.min(w.fails, 6))); // 10s … 5 min
    w.retry.unref?.();
  };
  async function connect() {
    if (w.stopped) return;
    let client;
    try {
      client = await imapClient(c, { socketTimeout: 10 * 60000, maxIdleTime: 4 * 60000 }); // re-IDLE every 4 min keeps the line alive
      w.client = client;
      client.on('error', () => {});
      client.on('exists', () => { clearTimeout(w.debounce); w.debounce = setTimeout(() => pollMailbox(id).catch(() => {}), 1000); });
      client.on('close', () => { if (w.client === client) { w.client = null; retryLater(); } });
      await client.connect();
      await client.mailboxOpen('INBOX', { readOnly: true }); // imapflow then waits in IDLE by itself
      w.fails = 0;
      pollMailbox(id).catch(() => {}); // catch anything that arrived while we were disconnected
    } catch (e) {
      if (w.client === client) w.client = null;
      try { client?.close(); } catch {}
      const m = String(e?.responseText || e?.message || e);
      // Wrong password: stop here (the periodic check reports it) instead of risking a brute-force block.
      // Saving a new password changes the key, which starts a fresh watcher.
      if (/auth|login|credentials/i.test(m)) { w.stopped = true; return; }
      retryLater();
    }
  }
  connect();
}
/** Start watchers for active mailboxes, stop them for removed/paused ones, restart them when settings change. */
async function syncWatchers() {
  if (process.env.MAIL_IDLE === 'false') return;
  const rows = await db('integrations').where({ type: TYPE, is_active: true }).select('id', 'config');
  const live = new Set();
  for (const r of rows) {
    const c = fromJson(r.config, {}); live.add(r.id);
    const w = watchers.get(r.id);
    if (w && w.key === watchKey(c)) continue;
    if (w) stopWatcher(r.id);
    startWatcher(r.id, c);
  }
  for (const id of [...watchers.keys()]) if (!live.has(id)) stopWatcher(id);
}
const resync = () => { if (timer) syncWatchers().catch((e) => console.error('[mail]', e.message)); };
export async function checkMailboxNow(orgId, id) {
  await mailboxRow(orgId, id);
  const imported = await pollMailbox(id);
  return { imported, mailbox: publicMailbox(await db('integrations').where({ id }).first()) };
}

// ------------------------------------------------------------------ replies
const quote = (m, who) => `On ${new Date(m.created_at).toUTCString()}, ${who} wrote:\n${String(m.body || '').split('\n').map((l) => `> ${l}`).join('\n')}`;

/** Send an agent's reply in an email conversation from its mailbox. */
export async function sendEmailReply(conversation, message) {
  const mailbox = await db('integrations').where({ id: conversation.mailbox_id, type: TYPE }).first();
  if (!mailbox) return false;
  const c = fromJson(mailbox.config, {});
  const visitor = conversation.visitor_id ? await db('visitors').where({ id: conversation.visitor_id }).first() : null;
  if (!visitor?.email) return false;
  const history = await db('messages').where({ conversation_id: conversation.id, is_internal_note: false }).whereNotNull('email_message_id').orderBy('created_at').select('email_message_id', 'sender_type', 'body', 'created_at');
  const lastIn = [...history].reverse().find((m) => m.sender_type === 'visitor');
  const agent = message.sender_id ? await db('users').where({ id: message.sender_id }).first() : null;
  const agentName = message.sender_name || agent?.name || '';
  const brand = c.display_name || (await db('organizations').where({ id: conversation.org_id }).first())?.name || c.email;
  const subjectBase = String(conversation.subject || 'Your message').replace(/^\s*(re|fw|fwd)\s*:\s*/i, '');
  const files = (message.attachments || []).map((a) => `📎 ${a.name || 'file'}: ${a.url?.startsWith('http') ? a.url : `${config.appUrl}${a.url || ''}`}`);
  // A mailbox with a designed footer (by its domain): the footer goes right under the reply, above the quoted email; mail apps
  // fold the quote and everything after it, so a footer at the very end is hidden. Without one: the plain "--" signature.
  const designed = footerFor(c.email);
  const quoted = lastIn ? quote(lastIn, visitor.name || visitor.email) : '';
  const text = [message.body, files.join('\n'), designed ? `${agentName}${designed.plain}`.trim() : `--\n${agentName ? `${agentName}\n` : ''}${brand}`, quoted].filter(Boolean).join('\n\n');
  const h = (x) => String(x).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const html = designed ? `<div style="white-space:pre-wrap;font-family:Arial,Helvetica,sans-serif;font-size:14px">${h([message.body, files.join('\n')].filter(Boolean).join('\n\n'))}</div>`
    + `${agentName ? `<p style="margin:16px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:14px">${h(agentName)}</p>` : ''}<div style="margin-top:16px;">${designed.footer}</div>`
    + (lastIn ? `<div style="margin-top:20px;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#555">On ${h(new Date(lastIn.created_at).toUTCString())}, ${h(visitor.name || visitor.email)} wrote:</div>`
      + `<blockquote style="margin:6px 0 0;padding-left:12px;border-left:3px solid #ccc;color:#555;white-space:pre-wrap">${h(lastIn.body || '')}</blockquote>` : '') : undefined;
  const messageId = `<${uuid()}@${c.email.split('@')[1]}>`;
  const mail = {
    from: { name: brand, address: c.email }, to: visitor.name ? { name: visitor.name, address: visitor.email } : visitor.email,
    subject: `Re: ${subjectBase}`, text, ...(html ? { html } : {}), messageId,
    inReplyTo: lastIn?.email_message_id || undefined, references: history.map((m) => m.email_message_id).slice(-20),
  };
  try {
    await (await smtpTransport(c)).sendMail(mail);
    await db('messages').where({ id: message.id }).update({ email_message_id: messageId });
    if (c.last_error) await saveConfig(mailbox.id, { last_error: null });
    if (!config.isTest) saveToSent(c, mail).catch(() => {}); // so the reply also shows in webmail
    return true;
  } catch (e) {
    const why = friendly(e);
    await saveConfig(mailbox.id, { last_error: `Sending failed: ${why}`, last_error_at: now() });
    await connectionAlert(mailbox, c.last_error, `Email ${c.email || ''}`.trim(), `Sending failed: ${why}`);
    await postMessage(conversation, { sender_type: 'system', body: `⚠️ This reply could not be emailed to ${visitor.email}. ${why}`, is_internal_note: true });
    return false;
  }
}

async function saveToSent(c, mail) {
  const MailComposer = (await import('nodemailer/lib/mail-composer/index.js')).default;
  const raw = await new MailComposer(mail).compile().build();
  const client = await imapClient(c);
  await client.connect();
  try {
    const boxes = await client.list();
    const sent = boxes.find((b) => b.specialUse === '\\Sent') || boxes.find((b) => /^(INBOX\.)?Sent( Items| Messages)?$/i.test(b.path));
    if (sent) await client.append(sent.path, raw, ['\\Seen']);
  } finally { await client.logout().catch(() => {}); }
}

// ------------------------------------------------------------------ wiring
let wired = false;
let timer = null;
export function initEmailInbox() {
  if (wired) return; wired = true;
  bus.on('message.created', ({ conversation, message }) => {
    if (!conversation?.mailbox_id || message.sender_type !== 'agent' || message.is_internal_note) return;
    sendEmailReply(conversation, message).catch((e) => console.error('[mail] reply failed:', e.message));
  });
}
/** Check every active mailbox on a timer (web process). */
export function startEmailPolling() {
  if (config.isTest || process.env.MAIL_POLLING === 'false' || timer) return;
  const tick = async () => {
    try {
      await syncWatchers(); // picks up mailboxes added from the dashboard or scripts/setup-mailboxes.js
      const rows = await db('integrations').where({ type: TYPE, is_active: true }).select('id');
      for (const r of rows) await pollMailbox(r.id); // one at a time: kind to shared mail servers
    } catch (e) { console.error('[mail]', e.message); }
  };
  setTimeout(tick, 5000);
  timer = setInterval(tick, POLL_MS);
  timer.unref();
  const idle = process.env.MAIL_IDLE !== 'false';
  console.log(`[mail] ${idle ? 'new emails arrive instantly (IMAP IDLE); full check' : 'checking connected mailboxes'} every ${POLL_MS / 1000}s`);
}
