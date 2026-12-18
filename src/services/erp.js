import { z } from 'zod';
import { db, fromJson, toJson, now } from '../db/index.js';
import { uuid, randomString, sha256, hmacHex, safeEqual } from '../lib/crypto.js';
import { AppError, badRequest, forbidden } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { config } from '../config.js';
import { encryptSecret, decryptSecret } from './email.js';
import { getEntitlements } from './entitlements.js';
import * as chat from './chat.js';
import * as files from './files.js';
import { markFromChat } from './salesauto.js';

/**
 * Applantics ERP: an agent presses "Quotation / Invoice" in a chat, makes the document in the ERP, and the ERP sends the PDF back into that chat.
 * One connection code (made here, pasted in the ERP) carries a shared secret. Both directions are signed with it:
 *   - the link opened in the ERP holds only a signed ticket (chat + agent + expiry), never the customer's details;
 *   - every ERP request signs its time, path and body, so nobody else can read a customer or post into a chat.
 */
const TYPE = 'erp';
const TICKET_HOURS = 12;
const REQUEST_HOURS = 60 * 24; // a request can wait in the ERP list for up to 60 days
export const http = { fetch: (...a) => fetch(...a) }; // replaced in tests
export const KINDS = { quotation: 'Quotation', invoice: 'Invoice', custom_bill: 'Bill' };

const b64 = (s) => Buffer.from(s).toString('base64url');
const rowFor = (orgId) => db('integrations').where({ org_id: orgId, type: TYPE }).first();
const cfgOf = (row) => fromJson(row?.config, {}) || {};

export async function status(orgId, { admin = false } = {}) {
  const row = await rowFor(orgId); const c = cfgOf(row);
  return admin ? { connected: !!c.erp_url, waiting: !!row && !c.erp_url, erp_url: c.erp_url || null, connected_at: c.connected_at || null } : { connected: !!c.erp_url };
}

/** A new connection code (shown once). It replaces the old one, so an old or leaked code stops working. */
export async function createCode(orgId, actor) {
  const old = await rowFor(orgId); const id = uuid(); const secret = randomString(48);
  await db.transaction(async (t) => {
    if (old) await t('integrations').where({ id: old.id }).delete();
    await t('integrations').insert({ id, org_id: orgId, type: TYPE, config: toJson({ secret_enc: encryptSecret(secret) }), is_active: true, created_at: now() });
  });
  await audit({ orgId, actorId: actor.id, action: 'integration.erp_code_created', targetType: 'integration', targetId: id });
  return `APL1.${b64(JSON.stringify({ u: config.appUrl, i: id, s: secret }))}`;
}

export async function disconnect(orgId, actor) {
  const row = await rowFor(orgId); if (!row) return;
  await db('integrations').where({ id: row.id }).delete();
  await audit({ orgId, actorId: actor.id, action: 'integration.erp_disconnected', targetType: 'integration', targetId: row.id });
}

/** The ERP page where this agent makes the document for this chat. */
export async function startLink(orgId, member, user, conversationId, kind) {
  const conv = await chat.getConversationFor(orgId, member, conversationId);
  const row = await rowFor(orgId); const c = cfgOf(row);
  if (!c.erp_url) throw badRequest('The ERP is not connected yet. An admin can connect it in Integrations.');
  return `${c.erp_url}/chat-link/start?t=${makeTicket(decryptSecret(c.secret_enc), conv, user, kind, TICKET_HOURS)}`;
}
function makeTicket(secret, conv, user, kind, hours) {
  const body = b64(JSON.stringify({ c: conv.id, u: user.id, k: kind, e: Date.now() + hours * 3600000 }));
  return `${body}.${hmacHex(secret, `ticket:${body}`)}`;
}

/** Put "this customer wants a quotation" in the ERP's Chat requests list, for whoever makes the documents there. */
export async function sendRequest(orgId, member, user, conversationId, { kind, note }) {
  const conv = await chat.getConversationFor(orgId, member, conversationId);
  const row = await rowFor(orgId); const c = cfgOf(row);
  if (!c.erp_url) throw badRequest('The ERP is not connected yet. An admin can connect it in Integrations.');
  if ((await getEntitlements(orgId)).restricted) throw forbidden('Workspace is restricted. Update billing to continue.');
  const secret = decryptSecret(c.secret_enc);
  const raw = JSON.stringify({ request_id: uuid(), ticket: makeTicket(secret, conv, user, kind, REQUEST_HOURS), kind, note: note || null, agent: user.name, channel: conv.channel, customer: await customerOf(conv) });
  const time = String(Math.floor(Date.now() / 1000));
  let r; let j;
  try {
    r = await http.fetch(`${c.erp_url}/api/chat-link/requests`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000), body: raw,
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-chat-id': row.id, 'x-chat-time': time, 'x-chat-signature': hmacHex(secret, `chat\n${time}\n/requests\n${sha256(raw)}`) } });
    j = await r.json().catch(() => ({}));
  } catch { throw badRequest('The ERP did not answer. Try again in a minute.'); }
  if (!r.ok || !j.ok) throw badRequest(j.error?.message || (r.status === 404 ? 'The ERP website needs an update before it can receive requests.' : `The ERP could not take the request (error ${r.status}).`));
  await chat.agentMessage(orgId, member, user, conv.id, { body: `📄 ${KINDS[kind]} requested from the ERP${note ? `: ${note}` : ''}`, is_internal_note: true });
}

/** Who sent this ERP request: checks the signature over time, path and body. Returns { row, secret }. */
export async function verifyRequest({ id, time, signature, path, raw }) {
  const denied = new AppError(401, 'erp_denied', 'The connection to the chat system is not valid. Make a new connection code in the chat system: Integrations, Applantics ERP.');
  const row = id ? await db('integrations').where({ id: String(id), type: TYPE, is_active: true }).first() : null;
  if (!row) throw denied;
  const secret = decryptSecret(cfgOf(row).secret_enc);
  if (!safeEqual(String(signature || ''), hmacHex(secret, `${time}\n${path}\n${sha256Raw(raw)}`))) throw denied;
  if (!(Math.abs(Date.now() / 1000 - Number(time)) <= 300)) throw new AppError(401, 'erp_clock', 'The ERP server clock is wrong. Correct the time on the ERP server.');
  return { row, secret };
}
const sha256Raw = (raw) => sha256(Buffer.isBuffer(raw) ? raw.toString('utf8') : '');

/** The ERP checks a pasted code and tells us its own address. */
export async function hello({ row }, body) {
  const url = String(body.erp_url || '').replace(/\/+$/, '');
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[\w./-]*)?$/i.test(url) && !(!config.isProd && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url))) throw badRequest('The ERP address must start with https://. Set APP_URL in the ERP.');
  await db('integrations').where({ id: row.id }).update({ config: toJson({ ...cfgOf(row), erp_url: url, connected_at: now() }), updated_at: now() });
  const org = await db('organizations').where({ id: row.org_id }).first('name');
  return { ok: true, workspace: org?.name || '' };
}

/** The chat and the agent in a ticket, checked again now: the agent must still be in the team and still see this chat. */
async function openTicket({ row, secret }, ticket) {
  const [body, sig] = String(ticket || '').split('.');
  if (!body || !sig || !safeEqual(sig, hmacHex(secret, `ticket:${body}`))) throw badRequest('This link is not valid. Press the Quotation / Invoice button in the chat again.');
  const t = JSON.parse(Buffer.from(body, 'base64url').toString());
  if (t.e < Date.now()) throw badRequest('This link has expired. Press the Quotation / Invoice button in the chat again.');
  const user = await db('users').where({ id: t.u }).first();
  const member = user && await db('memberships').where({ org_id: row.org_id, user_id: t.u }).first();
  if (!member) throw forbidden('You are no longer in this chat workspace.');
  const conv = await chat.getConversationFor(row.org_id, member, t.c);
  return { conv, user, member, kind: t.k };
}

export async function customer(conn, body) {
  const { conv, user, kind } = await openTicket(conn, body.ticket);
  return { kind, agent: user.name, channel: conv.channel, customer: await customerOf(conv) };
}
async function customerOf(conv) {
  const v = conv.visitor_id ? await db('visitors').where({ id: conv.visitor_id, org_id: conv.org_id }).first() : null;
  const c = conv.contact_id ? await db('contacts').where({ id: conv.contact_id, org_id: conv.org_id }).first() : null;
  return { name: c?.name || v?.name || '', phone: c?.phone || v?.phone || '', email: c?.email || v?.email || '' };
}

const docSchema = z.object({
  ticket: z.string().max(2000), send_id: z.string().min(8).max(100), kind: z.enum(Object.keys(KINDS)), number: z.string().min(1).max(100),
  amount: z.number().min(0).max(1e12), paid: z.number().min(0).max(1e12).default(0), pdf: z.string().min(1),
});
const rs = (n) => `Rs ${Number(n).toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;

/** Put the finished PDF in the chat as a message from the agent, and move the customer in the sales pipeline. */
export async function receiveDocument(conn, input) {
  const p = docSchema.safeParse(input);
  if (!p.success) throw badRequest(`The ERP sent an incomplete document (${p.error.issues[0]?.path.join('.')}).`);
  const d = p.data;
  const { conv, user, member } = await openTicket(conn, d.ticket);
  const orgId = conv.org_id;
  if ((await getEntitlements(orgId)).restricted) throw forbidden('The chat workspace is restricted. Update billing to continue.');
  const key = { org_id: orgId, send_id: d.send_id };
  const before = await db('erp_documents').where(key).first();
  if (before?.message_id) return { ok: true, duplicate: true, message_id: before.message_id };
  if (before && Date.now() - new Date(before.created_at) < 120000) throw new AppError(409, 'in_progress', 'This document is already being sent.');
  if (before) await db('erp_documents').where({ id: before.id }).delete(); // an earlier try stopped half-way
  const id = uuid();
  try { await db('erp_documents').insert({ id, ...key, conversation_id: conv.id, user_id: user.id, kind: d.kind, number: d.number, amount: d.amount, paid: d.paid, created_at: now() }); }
  catch (e) { if (await db('erp_documents').where(key).first()) throw new AppError(409, 'in_progress', 'This document is already being sent.'); throw e; }
  try {
    const label = KINDS[d.kind];
    const file = await files.saveUpload(orgId, { type: 'agent', id: user.id }, { name: `${label}-${d.number.replace(/[^\w-]+/g, '-')}.pdf`, buffer: Buffer.from(d.pdf, 'base64') });
    // Before the message: the automatic "a quotation file was sent" rule then finds the stage already right, with its amount.
    await moveStage(conv, user, d).catch((e) => console.error('[erp] stage', e.message));
    const message = await chat.agentMessage(orgId, member, user, conv.id, { body: `Here is your ${label.toLowerCase()} ${d.number}. Total: ${rs(d.amount)}`, attachments: [file] });
    await db('erp_documents').where({ id }).update({ message_id: message.id });
    return { ok: true, message_id: message.id };
  } catch (e) { await db('erp_documents').where({ id }).whereNull('message_id').delete(); throw e; }
}

/** Quotation → Quotation sent with its amount. Invoice or bill with a payment → Won. A customer who is already Won is never moved back. */
async function moveStage(conv, user, d) {
  const fresh = await db('conversations').where({ id: conv.id }).first();
  const c = fresh.contact_id ? await db('contacts').where({ id: fresh.contact_id }).first() : null;
  if (c?.stage === 'won') return;
  if (d.kind === 'quotation') await markFromChat(fresh, user, { stage: 'quotation', deal_value: d.amount });
  else if (d.paid > 0) await markFromChat(fresh, user, { stage: 'won', deal_value: d.amount });
}
