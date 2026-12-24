import { db, fromJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { config } from '../config.js';
import { verifyEmail, verificationsOf, port25Blocked, LABEL } from '../lib/emailverify.js';

/**
 * Email verifier: check a list of addresses before emailing them.
 *
 * A list comes from pasted text or a file (every address in it is picked out), from Lead finder (the businesses' addresses,
 * all or the ticked ones) or from Contacts. Its addresses are checked in the background, a few at a time, with
 * src/lib/emailverify.js (form, placeholder, typo, throw-away, mail server, and the mail server asked whether the mailbox
 * exists). Results are shared with Lead autopilot, which emails verified addresses only, and shown in Lead finder.
 * Results: valid (Verified) · invalid (Does not exist) · risky (Cannot be confirmed) · unknown (Not verified yet: Check again).
 */
export const MAX_LIST = 10000;
const PER_TICK = 40; const PARALLEL = 5;
const FIND = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}/gi;
export const pickEmails = (text) => [...new Set((String(text || '').match(FIND) || []).map((e) => e.toLowerCase().replace(/^[.]+|[.]+$/g, '')))];

const row = async (orgId, id) => { const l = await db('email_verify_lists').where({ org_id: orgId, id }).first(); if (!l) throw notFound('List not found'); return l; };

/** New list: { name, text } (pasted / file), or { source: 'lead_finder', ids? } or { source: 'contacts' }. */
export async function createList(orgId, input, actor) {
  const source = ['lead_finder', 'contacts'].includes(input.source) ? input.source : 'paste';
  let emails = []; let name = String(input.name || '').trim().slice(0, 200);
  if (source === 'paste') { emails = pickEmails(input.text); if (!name) name = `Checked ${new Date().toISOString().slice(0, 10)}`; }
  if (source === 'lead_finder') {
    const q = db('found_leads').where({ org_id: orgId }).whereNotNull('emails').where('emails', '<>', '[]').whereNot('status', 'ignored').select('emails');
    if (Array.isArray(input.ids) && input.ids.length) q.whereIn('id', input.ids.slice(0, MAX_LIST));
    emails = [...new Set((await q).flatMap((l) => fromJson(l.emails, []).map((e) => String(e.email || '').toLowerCase())).filter(Boolean))];
    if (!name) name = input.ids?.length ? `Lead finder: ${input.ids.length} businesses` : 'Lead finder: all businesses';
  }
  if (source === 'contacts') {
    emails = [...new Set((await db('contacts').where({ org_id: orgId }).whereNotNull('email').where('email', '<>', '').select('email')).map((c) => String(c.email).trim().toLowerCase()))];
    if (!name) name = 'All contacts';
  }
  if (!emails.length) throw badRequest(source === 'paste' ? 'No email address found in the text. Paste addresses (one per line, or any text that contains them).' : 'No email addresses to check there yet.');
  let capped = 0;
  if (source !== 'paste' && emails.length > MAX_LIST) { // Lead finder / Contacts: the addresses not checked yet first, up to the limit
    const known = new Set(Object.keys(await verificationsOf(emails)));
    emails = [...emails.filter((e) => !known.has(e)), ...emails.filter((e) => known.has(e))];
    capped = emails.length - MAX_LIST; emails = emails.slice(0, MAX_LIST);
  }
  if (emails.length > MAX_LIST) throw badRequest(`Up to ${MAX_LIST.toLocaleString('en')} addresses per list: this has ${emails.length.toLocaleString('en')}. Split it.`);
  const list = { id: uuid(), org_id: orgId, name, source, total: emails.length, status: 'running', created_by: actor?.id || null, created_at: now() };
  await db('email_verify_lists').insert(list);
  for (let i = 0; i < emails.length; i += 300) await db('email_verify_items').insert(emails.slice(i, i + 300).map((email) => ({ id: uuid(), list_id: list.id, org_id: orgId, email })));
  await audit({ orgId, actorId: actor?.id, action: 'email_verify.created', targetType: 'email_verify_list', targetId: list.id, meta: { total: emails.length, source } });
  kick();
  return { ...(await getList(orgId, list.id)), capped };
}

const countsOf = async (listId) => {
  const c = Object.fromEntries((await db('email_verify_items').where({ list_id: listId }).select('status').count({ n: '*' }).groupBy('status')).map((r) => [r.status || 'pending', Number(r.n)]));
  return { valid: c.valid || 0, invalid: c.invalid || 0, risky: c.risky || 0, unknown: c.unknown || 0, pending: c.pending || 0 };
};
const pub = async (l) => ({ ...l, counts: await countsOf(l.id), waiting: l.status === 'running' && port25Blocked()
  ? 'Waiting: this server cannot reach mail servers (outgoing port 25 is blocked), so mailboxes cannot be checked. Ask your VPS provider to open outgoing port 25. Checks try again every 30 minutes.' : null });

export async function listLists(orgId) {
  const out = []; for (const l of await db('email_verify_lists').where({ org_id: orgId }).orderBy('created_at', 'desc').limit(100)) out.push(await pub(l));
  return out;
}
/** A list with its addresses (filter: valid | invalid | risky | unknown | pending). */
export async function getList(orgId, id, { filter = '', limit = 2000 } = {}) {
  const l = await row(orgId, id);
  const q = db('email_verify_items').where({ list_id: id }).orderBy('email').limit(Math.min(limit, MAX_LIST)).select('id', 'email', 'status', 'reason', 'checked_at');
  if (filter === 'pending') q.whereNull('status'); else if (filter) q.where({ status: filter });
  return { ...(await pub(l)), items: (await q).map((i) => ({ ...i, label: i.status ? LABEL[i.status] : 'Checking…' })) };
}
/** recheck: addresses not verified yet are checked again · delete. */
export async function setListState(orgId, id, action, actor) {
  await row(orgId, id);
  if (action === 'recheck') {
    const emails = (await db('email_verify_items').where({ list_id: id, status: 'unknown' }).select('email')).map((i) => i.email);
    if (!emails.length) throw badRequest('Every address in this list has an answer already.');
    // Asked again now, not from the stored answer.
    for (let i = 0; i < emails.length; i += 300) await db('email_verifications').whereIn('email', emails.slice(i, i + 300)).where({ status: 'unknown' }).update({ tries: 0, checked_at: '2000-01-01T00:00:00.000Z' });
    await db('email_verify_items').where({ list_id: id, status: 'unknown' }).update({ status: null, reason: null, checked_at: null });
    await db('email_verify_lists').where({ id }).update({ status: 'running', finished_at: null });
    kick();
    return getList(orgId, id);
  }
  if (action === 'delete') {
    await db('email_verify_items').where({ list_id: id }).delete();
    await db('email_verify_lists').where({ id }).delete();
    await audit({ orgId, actorId: actor?.id, action: 'email_verify.deleted', targetType: 'email_verify_list', targetId: id });
    return { ok: true };
  }
  throw badRequest('Unknown action');
}
/** One address, checked now (its stored answer is used while fresh). */
export async function checkOne(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) throw badRequest('Type an email address.');
  const v = await verifyEmail(e);
  return { email: e, status: v.status, label: LABEL[v.status], reason: v.reason, checked_at: v.checked_at };
}

// ------------------------------------------------------------------ background
let ticking = false;
/** Checks the next addresses of the running lists. Addresses wait while port 25 is blocked. */
export async function runEmailVerifyTick() {
  if (ticking) return; ticking = true;
  try {
    // Each workspace's oldest running list gets its share, so one big list does not hold up the others.
    const running = await db('email_verify_lists').where({ status: 'running' }).orderBy('created_at');
    const share = Math.max(PARALLEL, Math.ceil(PER_TICK / Math.max(1, new Set(running.map((l) => l.org_id)).size)));
    const served = new Set();
    for (const l of running) {
      if (port25Blocked()) break;
      if (served.has(l.org_id)) continue;
      const items = await db('email_verify_items').where({ list_id: l.id }).whereNull('status').limit(share);
      if (!items.length) { await db('email_verify_lists').where({ id: l.id }).update({ status: 'done', finished_at: now() }); continue; } // finished: the workspace's next list gets the turn
      served.add(l.org_id);
      for (let i = 0; i < items.length && !port25Blocked(); i += PARALLEL) {
        await Promise.all(items.slice(i, i + PARALLEL).map(async (it) => {
          const v = await verifyEmail(it.email);
          if (v.blocked) return; // stays waiting: not this address's fault
          await db('email_verify_items').where({ id: it.id }).update({ status: v.status, reason: v.reason, checked_at: v.checked_at });
        }));
      }
    }
  } finally { ticking = false; }
}
let timer = null;
function kick() { if (timer && !config.isTest) setTimeout(() => runEmailVerifyTick().catch((e) => console.error('[email verify]', e.message)), 1000).unref(); }
export function startEmailVerifier() {
  if (timer || config.isTest) return;
  timer = setInterval(() => runEmailVerifyTick().catch((e) => console.error('[email verify]', e.message)), 15000);
  timer.unref();
}
