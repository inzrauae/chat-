import crypto from 'node:crypto';
import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { AppError, badRequest, notFound } from '../lib/errors.js';
import { bus } from '../lib/bus.js';
import { audit } from '../lib/audit.js';
import { decryptSecret } from './email.js';
import { graph, friendly, waHooks } from './whatsapp.js';
import { postMessage, updateVisitorIdentity } from './chat.js';
import { upsertCallRequest } from './followup.js';

/**
 * WhatsApp calls (Meta Cloud API Calling, user-initiated): a customer taps the call button in WhatsApp; Meta sends a "connect"
 * webhook with the caller's WebRTC offer. Every dashboard of the workspace rings; the first agent who answers creates the WebRTC
 * answer in the browser (microphone), we send it to Meta (pre_accept, then accept) and the call is between that browser and the
 * customer's phone. Meta's "terminate" webhook ends it, with the duration. A call nobody answered becomes a 📵 missed call on the
 * Need call page, with a 🔔 for the team. Each call leaves one line in the customer's chat.
 *
 * Customers calling the business are free (Meta charges only calls the business makes).
 */
const RING_MS = 90000; // Meta stops ringing after 30–60 s; a call still "ringing" after this was missed (its webhook was lost)

const publicCall = (c, extra = {}) => ({ id: c.id, conversation_id: c.conversation_id, whatsapp_id: c.whatsapp_id, phone: c.phone, name: c.name, status: c.status,
  answered_by: c.answered_by, answered_name: c.answered_name, connected_at: c.connected_at, ended_at: c.ended_at, duration: c.duration, created_at: c.created_at, ...extra });
const emit = (orgId, type, call, extra) => bus.emit('wacall', { orgId, type, call: publicCall(call, extra) });

async function numberOf(orgId, whatsappId) {
  const r = await db('integrations').where({ org_id: orgId, id: whatsappId, type: 'whatsapp_cloud' }).first();
  if (!r) throw notFound('WhatsApp number not found');
  const c = fromJson(r.config, {});
  return { row: r, config: c, token: decryptSecret(c.access_token_enc), phoneId: c.phone_number_id };
}

/** The customer's chat for this number (made if there is none), like an incoming message would. */
async function chatFor(row, phone, name) {
  const website = await db('websites').where({ id: row.website_id }).first();
  if (!website) return null;
  let visitor = await db('visitors').where({ website_id: website.id, phone }).orderBy('created_at').first();
  if (!visitor) {
    visitor = { id: uuid(), org_id: website.org_id, website_id: website.id, token_hash: crypto.randomBytes(32).toString('hex'), name, phone, user_agent: 'WhatsApp', page_views: 0, visits: 0, last_seen_at: now(), created_at: now() };
    await db('visitors').insert(visitor);
  }
  visitor = await updateVisitorIdentity(visitor, { phone, name: visitor.name || name });
  let conv = await db('conversations').where({ org_id: row.org_id, whatsapp_id: row.id, visitor_id: visitor.id }).whereIn('status', ['open', 'pending']).orderBy('created_at', 'desc').first();
  if (!conv) {
    conv = { id: uuid(), org_id: row.org_id, website_id: website.id, visitor_id: visitor.id, contact_id: visitor.contact_id, department_id: website.department_id, whatsapp_id: row.id,
      assigned_user_id: null, status: 'open', channel: 'whatsapp', bot_active: false, subject: '📞 WhatsApp call', tags: toJson([]), last_message_at: now(), created_at: now() };
    await db('conversations').insert(conv);
    bus.emit('conversation.created', { orgId: row.org_id, conversation: conv });
  }
  return { conv, visitor };
}

const mmss = (s) => { s = Math.max(0, Math.round(Number(s) || 0)); return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`; };
const statusOf = (c) => String(Array.isArray(c.status) ? c.status[0] : c.status || '').toUpperCase();

/** One call event from Meta's "calls" webhook (value.calls[]); `contacts` gives the caller's WhatsApp name. */
export async function onCallWebhook(row, c, contacts = []) {
  if (!c?.id) return;
  // Only the end of a call arrives (seen for calls answered on the phone): log it as a phone call.
  if (c.event === 'terminate' && !(await db('wa_calls').where({ id: c.id }).first('id'))) await onCallWebhook(row, { ...c, event: 'connect', session: null }, contacts);
  if (c.event === 'connect') {
    if (c.direction && c.direction !== 'USER_INITIATED') return; // calls we make: not used yet
    if (await db('wa_calls').where({ id: c.id }).first('id')) return; // Meta retries deliveries
    const digits = String(c.from || '').replace(/\D/g, '');
    const name = String(contacts.find((x) => x.wa_id === c.from)?.profile?.name || contacts[0]?.profile?.name || '').trim().slice(0, 200) || null;
    const chat = digits ? await chatFor(row, `+${digits}`, name) : null;
    // A number with calls turned on here rings in the dashboard. Any other number (e.g. shared with the WhatsApp Business app) rings
    // on the phone as usual: the call is only logged (answered / missed) when Meta tells us how it ended.
    const inDashboard = !!fromJson(row.config, {}).calls_on && !!c.session?.sdp;
    const call = { id: String(c.id).slice(0, 200), org_id: row.org_id, whatsapp_id: row.id, conversation_id: chat?.conv.id || null, visitor_id: chat?.visitor.id || null,
      phone: digits ? `+${digits}` : null, name: name || chat?.visitor.name || null, direction: 'in', status: inDashboard ? 'ringing' : 'phone', offer_sdp: inDashboard ? c.session.sdp : null, created_at: now(), updated_at: now() };
    await db('wa_calls').insert(call);
    if (!inDashboard) return;
    const site = await db('websites').where({ id: row.website_id }).first('name');
    emit(row.org_id, 'ringing', call, { website: site?.name || '', number: fromJson(row.config, {}).display_phone || '', offer_sdp: call.offer_sdp });
    return;
  }
  if (c.event !== 'terminate') return;
  const call = await db('wa_calls').where({ id: c.id, org_id: row.org_id }).first();
  if (!call) return;
  const talked = ['connected', 'ended'].includes(call.status) || Number(c.duration) > 0;
  const onPhone = call.status === 'phone' || (call.status === 'ended' && call.answered_name === 'the phone app');
  const status = talked ? 'ended' : statusOf(c) === 'FAILED' && call.status === 'answering' ? 'failed' : 'missed';
  const patch = { status, offer_sdp: null, ended_at: now(), duration: Number.isFinite(Number(c.duration)) ? Number(c.duration) : null, updated_at: now(),
    ...(onPhone && talked ? { answered_name: 'the phone app' } : {}),
    ...(c.errors?.length ? { error: String(c.errors[0].message || c.errors[0].code).slice(0, 500) } : {}) };
  const wasFinal = ['ended', 'missed', 'failed'].includes(call.status);
  await db('wa_calls').where({ id: call.id }).update(patch);
  const done = { ...call, ...patch };
  if (!onPhone) emit(row.org_id, 'ended', done);
  if (!wasFinal) await logCall(done);
}

/** The call's one line in the chat, and a missed call on Need call. */
async function logCall(call) {
  const conv = call.conversation_id ? await db('conversations').where({ id: call.conversation_id }).first() : null;
  if (!conv) return;
  const by = call.answered_name === 'the phone app' ? ' · answered on the phone' : call.answered_name ? ` · answered by ${call.answered_name}` : '';
  const body = call.status === 'ended' ? `📞 WhatsApp call${call.duration ? ` · ${mmss(call.duration)}` : ''}${by}`
    : call.status === 'failed' ? `📞 WhatsApp call could not be connected${call.error ? ` (${call.error})` : ''}` : '📵 Missed WhatsApp call';
  await postMessage(conv, { sender_type: 'system', body });
  if (call.status !== 'ended') await upsertCallRequest(conv, { title: '📵 Missed WhatsApp call' }).catch((e) => console.error('[calls]', e.message));
}

/** Calls ringing now (a dashboard opened while a customer is calling rings too). */
export async function ringing(orgId) {
  const since = new Date(Date.now() - RING_MS).toISOString();
  const rows = await db('wa_calls').where({ org_id: orgId, status: 'ringing' }).where('created_at', '>=', since).orderBy('created_at');
  const sites = Object.fromEntries((await db('integrations as i').leftJoin('websites as w', 'w.id', 'i.website_id').where('i.org_id', orgId).select('i.id', 'w.name', 'i.config'))
    .map((r) => [r.id, { website: r.name || '', number: fromJson(r.config, {}).display_phone || '' }]));
  return rows.map((c) => publicCall(c, { ...(sites[c.whatsapp_id] || {}), offer_sdp: c.offer_sdp }));
}

/**
 * An agent answers: the browser made the WebRTC answer to the caller's offer. The first agent wins; the call is pre-accepted (the
 * connection starts) and accepted at Meta. The browser starts sending audio once this returns.
 */
export async function answer(orgId, user, callId, sdp) {
  if (!/^v=0/.test(String(sdp || '').trim())) throw badRequest('The browser did not make an audio answer. Allow the microphone and try again.');
  const call = await db('wa_calls').where({ org_id: orgId, id: callId }).first();
  if (!call) throw notFound('Call not found');
  const won = await db('wa_calls').where({ id: callId, status: 'ringing' }).update({ status: 'answering', answered_by: user.id, answered_name: String(user.name || '').slice(0, 100), updated_at: now() });
  if (!won) {
    const c = await db('wa_calls').where({ id: callId }).first();
    throw new AppError(409, 'call_taken', ['answering', 'connected'].includes(c.status) ? `${c.answered_name || 'Someone else'} answered this call.` : 'The customer has hung up.');
  }
  const n = await numberOf(orgId, call.whatsapp_id);
  const session = { sdp_type: 'answer', sdp: String(sdp) };
  try {
    await graph(n.token, 'POST', `/${n.phoneId}/calls`, { messaging_product: 'whatsapp', call_id: callId, action: 'pre_accept', session });
    await graph(n.token, 'POST', `/${n.phoneId}/calls`, { messaging_product: 'whatsapp', call_id: callId, action: 'accept', session });
  } catch (e) {
    await db('wa_calls').where({ id: callId }).update({ status: 'ringing', answered_by: null, answered_name: null, error: String(e.message).slice(0, 500), updated_at: now() });
    throw badRequest(`WhatsApp did not connect the call: ${friendly(e)}`);
  }
  await db('wa_calls').where({ id: callId }).update({ status: 'connected', connected_at: now(), offer_sdp: null, updated_at: now() });
  const fresh = await db('wa_calls').where({ id: callId }).first();
  emit(orgId, 'answered', fresh);
  if (fresh.conversation_id) { // the agent who answered takes the chat, like a reply would
    await db('conversations').where({ id: fresh.conversation_id, org_id: orgId }).whereNull('assigned_user_id').update({ assigned_user_id: user.id, bot_active: false });
  }
  return publicCall(fresh);
}

/** The agent hangs up (the customer hanging up comes as Meta's terminate webhook). */
export async function hangup(orgId, user, callId) {
  const call = await db('wa_calls').where({ org_id: orgId, id: callId }).first();
  if (!call) throw notFound('Call not found');
  if (['ended', 'missed', 'failed'].includes(call.status)) return publicCall(call);
  const n = await numberOf(orgId, call.whatsapp_id);
  try { await graph(n.token, 'POST', `/${n.phoneId}/calls`, { messaging_product: 'whatsapp', call_id: callId, action: 'terminate' }); }
  catch (e) { console.error('[calls] terminate:', e.message); } // already over at Meta: the webhook settles it
  const talked = ['connected', 'answering'].includes(call.status);
  const patch = { status: talked ? 'ended' : 'missed', offer_sdp: null, ended_at: now(), updated_at: now(),
    ...(talked && call.connected_at ? { duration: Math.round((Date.now() - Date.parse(call.connected_at)) / 1000) } : {}) };
  await db('wa_calls').where({ id: callId }).update(patch);
  const done = { ...call, ...patch };
  emit(orgId, 'ended', done);
  await logCall(done);
  void user;
  return publicCall(done);
}

/** Calls of one chat, newest first (the chat shows them). */
export async function callsOfConversation(orgId, conversationId) {
  return (await db('wa_calls').where({ org_id: orgId, conversation_id: conversationId }).orderBy('created_at', 'desc').limit(50)).map((c) => publicCall(c));
}

// ------------------------------------------------------------------ calling on / off at Meta, per number
/** Meta's calling settings of a number: { on, status, icon, error }. */
export async function callingState(orgId, whatsappId) {
  const n = await numberOf(orgId, whatsappId);
  try {
    const s = await graph(n.token, 'GET', `/${n.phoneId}/settings`);
    const c = s.calling || {};
    const restricted = (c.restrictions?.restrictions_list || []).find((r) => r.type === 'RESTRICTED_USER_INITIATED_CALLING');
    return { on: c.status === 'ENABLED', status: c.status || 'NOT_SET', icon: c.call_icon_visibility || null, restricted: restricted ? restricted.reason || 'Meta has paused calls to this number for a while.' : null, error: null };
  } catch (e) { return { on: false, status: null, icon: null, restricted: null, error: friendly(e) }; }
}
/** Turn customer calls on (call button shown in WhatsApp) or off for a number. */
export async function setCalling(orgId, whatsappId, on, actor) {
  const n = await numberOf(orgId, whatsappId);
  const calling = on ? { status: 'ENABLED', call_icon_visibility: 'DEFAULT', callback_permission_status: 'DISABLED' } : { status: 'DISABLED' };
  try { await graph(n.token, 'POST', `/${n.phoneId}/settings`, { calling }); }
  catch (e) { throw badRequest(`Meta did not change the call setting: ${friendly(e)}`); }
  const cfg = fromJson(n.row.config, {});
  await db('integrations').where({ id: n.row.id }).update({ config: toJson({ ...cfg, calls_on: !!on }), updated_at: now() });
  await audit({ orgId, actorId: actor?.id, action: on ? 'integration.whatsapp_calls_on' : 'integration.whatsapp_calls_off', targetType: 'integration', targetId: n.row.id });
  return callingState(orgId, whatsappId);
}

/** A call left "ringing" because Meta's terminate webhook never came: missed, once it can no longer be ringing. */
export async function sweepStaleCalls() {
  const old = await db('wa_calls').whereIn('status', ['ringing', 'answering']).where('created_at', '<', new Date(Date.now() - RING_MS).toISOString());
  for (const c of old) {
    if (!(await db('wa_calls').where({ id: c.id, status: c.status }).update({ status: 'missed', offer_sdp: null, ended_at: now(), updated_at: now() }))) continue;
    const done = { ...c, status: 'missed' }; emit(c.org_id, 'ended', done); await logCall(done);
  }
}

let wired = false;
export function initWhatsAppCalls() {
  if (wired) return; wired = true;
  (waHooks.calls ||= []).push((row, c, contacts) => onCallWebhook(row, c, contacts));
  if (process.env.NODE_ENV !== 'test') setInterval(() => sweepStaleCalls().catch((e) => console.error('[calls]', e.message)), 60000).unref();
}
