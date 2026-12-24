import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { config } from '../config.js';
import { CATEGORIES, AREAS, SOURCES, createSearch, setSearchState, addToContacts } from './leadfinder.js';
import { isHtml } from './emailcampaigns.js';
import { getSesSettings } from './ses.js';
import { trackingCounts, TRACK_COLS } from './emailtracking.js';
import { verifyEmail, verificationsOf, port25Blocked, MAX_TRIES, KEEP, LABEL as VERIFY_LABEL } from '../lib/emailverify.js';

/**
 * Lead autopilot: finds new businesses and emails them, with nobody clicking.
 *
 * Each autopilot has a list of business types and districts. It runs one Lead finder search at a time through every
 * (type, district) pair; when the round is done it waits `repeat_days` and starts again (searches keep only businesses
 * not found before, so a new round finds only new ones). Every business found that publishes an email address becomes
 * a contact (source lead_finder) and is queued in the autopilot's own email campaign, which stays open and sends at the
 * autopilot's pace through Amazon SES, from the chosen mailbox's address (so replies come back to the Inbox).
 *
 * Never emailed: an address that unsubscribed or bounced, an address any autopilot already emailed, and an address that
 * already belongs to a contact who did not come from Lead finder (a customer or someone who wrote to you).
 * At most `per_day` new businesses are queued in any 24 hours.
 * With `use_manual` (on by default) it also takes the businesses found in Lead finder by hand (searches no autopilot started)
 * of its business types, in any district; each business is taken by one autopilot only (found_leads.autopilot_id).
 * Never emailed either: an address any email campaign already sent to.
 * With `web_leads` ('*' = every website, or one website) it also emails the new leads from your websites (chat visitors who
 * left their email), before the found businesses, an hour after they came in, once: not customers (won / lost), not unsubscribed, not anyone already emailed.
 * With `web_leads_all` it also emails the website leads and customers already in Contacts (any stage, any date), still once,
 * never the unsubscribed or anyone already emailed.
 *
 * Only verified addresses are emailed (src/lib/emailverify.js): before an address is queued, its mail server must confirm the
 * mailbox exists. Of a business's addresses the first verified one is used; a business none of whose addresses exist is
 * skipped ("Email does not exist"), one whose addresses cannot be confirmed (the domain accepts every address, the mailbox is
 * full, or no answer after several tries) too ("Email could not be verified"); one whose mail server did not answer yet is
 * looked at again later (found_leads.verify_after). The sending checks again just before each email.
 */
const VERIFY_PER_TICK = 25; // new mailbox checks per autopilot per minute (each can take a few seconds)
const WEB_WAIT = 3600000; // a website lead is emailed an hour after it came in (they may still be chatting)
const MAILBOX = 'email_inbox';
const QUEUE_PER_TICK = 50;
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const DAY = 86400000;
const clip = (s, n) => (s === undefined || s === null || s === '' ? null : String(s).trim().slice(0, n) || null);
export const OUTREACH = { queued: 'Emailed', skipped_unsubscribed: 'Unsubscribed or bounced', skipped_emailed: 'Already emailed', skipped_customer: 'Already a contact', skipped_bad_email: 'Email not usable', skipped_invalid_email: 'Email does not exist', skipped_unverified: 'Email could not be verified' };

// ------------------------------------------------------------------ settings
/** Every (business type, district) pair, in the order they are searched. "All Sri Lanka" stands alone. */
export const pairsOf = (ap) => {
  const cats = fromJson(ap.categories, []); const areas = fromJson(ap.areas, []);
  return cats.flatMap((c) => areas.map((a) => [c, a]));
};
function clean(input, prev = {}) {
  const v = { ...prev, ...input };
  const out = {
    name: String(v.name || '').trim().slice(0, 200),
    categories: [...new Set((Array.isArray(v.categories) ? v.categories : fromJson(v.categories, [])).map(String))].filter((k) => CATEGORIES[k]).slice(0, 30),
    areas: [...new Set((Array.isArray(v.areas) ? v.areas : fromJson(v.areas, [])).map(String))].filter((k) => AREAS[k]),
    source: String(v.source || 'all'), keyword: clip(v.keyword, 120),
    mailbox_id: String(v.mailbox_id || ''), website_id: v.website_id || null,
    design: v.design && /^[a-z0-9-]{1,40}$/.test(v.design) ? v.design : null,
    subject: String(v.subject || '').trim().slice(0, 300), body: String(v.body || '').trim(),
    per_day: Math.min(Math.max(Math.round(Number(v.per_day) || 100), 10), 5000),
    per_hour: Math.min(Math.max(Math.round(Number(v.per_hour) || 50), 10), 1000),
    repeat_days: Math.min(Math.max(Math.round(Number(v.repeat_days) || 30), 7), 180),
    use_manual: v.use_manual === undefined || v.use_manual === null ? true : !!v.use_manual,
    web_leads: v.web_leads ? String(v.web_leads) : null,
    web_leads_all: !!v.web_leads && !!v.web_leads_all && v.web_leads_all !== 0,
  };
  if (out.areas.includes('LK')) out.areas = ['LK'];
  if (!out.categories.length) throw badRequest('Choose at least one business type.');
  if (!out.areas.length) throw badRequest('Choose at least one district.');
  if (!SOURCES[out.source]) throw badRequest('Choose where to search.');
  if (out.categories.includes('custom') && (!out.keyword || out.source === 'osm')) throw badRequest('"Your own words" needs the words to search for, and a source other than OpenStreetMap.');
  if (!out.subject) throw badRequest('Write the subject.');
  if (!out.body) throw badRequest('Write the message, or pick a design.');
  if (out.body.length > (isHtml(out.body) ? 100000 : 20000)) throw badRequest('The message is too long.');
  if (!out.name) out.name = out.subject.replace(/\{(name|business)\}[,!]?\s*/g, '').trim().slice(0, 200) || 'Lead autopilot';
  return out;
}
async function checkRefs(orgId, a) {
  const box = await db('integrations').where({ org_id: orgId, type: MAILBOX, id: a.mailbox_id }).first();
  if (!box) throw badRequest('Choose the mailbox to send from.');
  if (a.website_id && !(await db('websites').where({ org_id: orgId, id: a.website_id }).first('id'))) throw badRequest('Website not found.');
  if (a.web_leads && a.web_leads !== '*' && !(await db('websites').where({ org_id: orgId, id: a.web_leads }).first('id'))) throw badRequest('Website not found.');
  if (a.source === 'google' && !(await db('integrations').where({ org_id: orgId, type: 'google_places', is_active: true }).first('id'))) throw badRequest('Add your Google Places API key in Lead finder first, or search the free sources.');
}
const row = async (orgId, id) => { const ap = await db('lead_autopilots').where({ org_id: orgId, id }).first(); if (!ap) throw notFound('Autopilot not found'); return ap; };

export async function createAutopilot(orgId, input, actor) {
  const a = clean(input); await checkRefs(orgId, a);
  const ap = { id: uuid(), org_id: orgId, ...a, web_leads_since: a.web_leads ? now() : null, categories: toJson(a.categories), areas: toJson(a.areas), status: input.start === false ? 'paused' : 'running',
    state: toJson({ next: 0, round: 1, round_started_at: now() }), created_by: actor?.id || null, created_at: now(), updated_at: now() };
  await db('lead_autopilots').insert(ap);
  await ensureCampaign(ap);
  await audit({ orgId, actorId: actor?.id, action: 'lead_autopilot.created', targetType: 'lead_autopilot', targetId: ap.id });
  if (ap.status === 'running') kick();
  return getAutopilot(orgId, ap.id);
}
export async function updateAutopilot(orgId, id, input, actor) {
  const prev = await row(orgId, id);
  const a = clean(input, { ...prev, categories: fromJson(prev.categories, []), areas: fromJson(prev.areas, []) }); await checkRefs(orgId, a);
  const target = (x) => JSON.stringify([x.categories, x.areas, x.source, x.keyword || null]);
  const retarget = target(a) !== target({ categories: fromJson(prev.categories, []), areas: fromJson(prev.areas, []), source: prev.source, keyword: prev.keyword || null });
  const patch = { ...a, web_leads_since: a.web_leads ? (prev.web_leads ? prev.web_leads_since : now()) : null, categories: toJson(a.categories), areas: toJson(a.areas), updated_at: now(), last_error: null,
    ...(retarget ? { state: toJson({ next: 0, round: (fromJson(prev.state, {}).round || 1) + 1, round_started_at: now() }) } : {}) };
  await db('lead_autopilots').where({ id }).update(patch);
  if (retarget) { // the old list's search stops; the new list starts from the top (businesses already found are not found again)
    await db('lead_searches').where({ org_id: orgId, autopilot_id: id }).whereIn('status', ['running', 'paused']).update({ status: 'done', updated_at: now() });
  }
  await ensureCampaign(await row(orgId, id));
  await audit({ orgId, actorId: actor?.id, action: 'lead_autopilot.updated', targetType: 'lead_autopilot', targetId: id });
  kick();
  return getAutopilot(orgId, id);
}
/** pause | resume | run (one step now) | delete. Pausing also pauses its search and its sending. */
export async function setAutopilotState(orgId, id, action, actor) {
  const ap = await row(orgId, id);
  const camp = ap.campaign_id ? await db('email_campaigns').where({ id: ap.campaign_id }).first() : null;
  if (action === 'pause') {
    await db('lead_autopilots').where({ id }).update({ status: 'paused', updated_at: now() });
    if (camp?.status === 'sending') await db('email_campaigns').where({ id: camp.id }).update({ status: 'paused', updated_at: now() });
    for (const s of await db('lead_searches').where({ org_id: orgId, autopilot_id: id, status: 'running' })) await setSearchState(orgId, s.id, 'pause');
  } else if (action === 'resume') {
    // Bounce check counts again from here, so earlier bounces do not pause it straight away.
    await db('lead_autopilots').where({ id }).update({ status: 'running', last_error: null, state: toJson({ ...fromJson(ap.state, {}), bounce_from: now() }), updated_at: now() });
    if (camp && ['paused', 'done'].includes(camp.status)) await db('email_campaigns').where({ id: camp.id }).update({ status: 'sending', last_error: null, updated_at: now() });
    for (const s of await db('lead_searches').where({ org_id: orgId, autopilot_id: id, status: 'paused' })) await setSearchState(orgId, s.id, 'resume');
    kick();
  } else if (action === 'run') {
    if (ap.status !== 'running') throw badRequest('Resume the autopilot first.');
    // In the background: checking mailboxes can take minutes, longer than a page waits for an answer.
    step(ap).catch(async (e) => { console.error('[lead autopilot]', ap.id, e.message); await db('lead_autopilots').where({ id: ap.id }).update({ last_error: clip(e.message, 500), updated_at: now() }).catch(() => {}); });
  } else if (action === 'delete') {
    // The campaign and its report stay (cancelled), so the businesses it emailed are never emailed again by another autopilot.
    if (camp && ['sending', 'paused', 'draft'].includes(camp.status)) await db('email_campaigns').where({ id: camp.id }).update({ status: 'cancelled', finished_at: now(), updated_at: now() });
    for (const s of await db('lead_searches').where({ org_id: orgId, autopilot_id: id }).whereIn('status', ['running', 'paused'])) await db('lead_searches').where({ id: s.id }).update({ status: 'done', updated_at: now() });
    await db('email_campaign_recipients').where({ campaign_id: ap.campaign_id || '', status: 'queued' }).update({ status: 'failed', error: 'Autopilot deleted', sent_at: now() });
    await db('lead_autopilots').where({ id }).delete();
    await audit({ orgId, actorId: actor?.id, action: 'lead_autopilot.deleted', targetType: 'lead_autopilot', targetId: id });
    return { ok: true };
  }
  return getAutopilot(orgId, id);
}

/** The autopilot's rolling email campaign, created once and kept in step with the autopilot's message, mailbox and pace. */
async function ensureCampaign(ap) {
  const fields = { mailbox_id: ap.mailbox_id, name: `Autopilot: ${ap.name}`.slice(0, 200), subject: ap.subject, body: ap.body, per_hour: ap.per_hour };
  const camp = ap.campaign_id ? await db('email_campaigns').where({ id: ap.campaign_id }).first() : null;
  if (camp) {
    if (Object.entries(fields).some(([k, v]) => camp[k] !== v)) await db('email_campaigns').where({ id: camp.id }).update({ ...fields, updated_at: now() });
    if (camp.status === 'cancelled') await db('email_campaigns').where({ id: camp.id }).update({ status: ap.status === 'running' ? 'sending' : 'paused', finished_at: null, updated_at: now() });
    return { ...camp, ...fields };
  }
  const c = { id: uuid(), org_id: ap.org_id, autopilot_id: ap.id, ...fields, audience: toJson({ autopilot: ap.id }), status: ap.status === 'running' ? 'sending' : 'paused',
    created_by: ap.created_by, created_at: now(), started_at: now(), updated_at: now() };
  await db('email_campaigns').insert(c);
  await db('lead_autopilots').where({ id: ap.id }).update({ campaign_id: c.id });
  ap.campaign_id = c.id;
  return c;
}

// ------------------------------------------------------------------ the work
/** Starts the next search of the round, or a new round after repeat_days. */
async function nextSearch(ap) {
  const st = { next: 0, round: 1, ...fromJson(ap.state, {}) }; const pairs = pairsOf(ap);
  const save = (extra = {}) => db('lead_autopilots').where({ id: ap.id }).update({ state: toJson(st), updated_at: now(), ...extra });
  if (st.next >= pairs.length) {
    if (!st.round_done_at) { st.round_done_at = now(); await save(); }
    if (Date.now() - Date.parse(st.round_done_at) < ap.repeat_days * DAY) return null;
    Object.assign(st, { next: 0, round: st.round + 1, round_started_at: now(), round_done_at: null });
  }
  const [category, area] = pairs[st.next];
  try {
    await createSearch(ap.org_id, { category, area, source: ap.source, keyword: ap.keyword || undefined }, { id: ap.created_by }, { autopilot_id: ap.id });
  } catch (e) {
    if (!/already running/i.test(e.message)) { await save({ last_error: clip(`Search ${CATEGORIES[category]?.label} · ${AREAS[area]}: ${e.message}`, 500) }); return null; }
    // the same search is already running from the Lead finder page: leave it to that one and go on
  }
  st.next += 1;
  await save({ last_error: null });
  return [category, area];
}

/** Queues the businesses its searches found that have an email, within the daily limit. Returns how many were queued. */
async function queueLeads(ap) {
  const camp = await db('email_campaigns').where({ id: ap.campaign_id }).first();
  if (!camp || camp.status === 'cancelled') return 0;
  const dayAgo = new Date(Date.now() - DAY).toISOString();
  const [{ n }] = await db('email_campaign_recipients').where({ campaign_id: camp.id }).where('created_at', '>=', dayAgo).count({ n: '*' });
  let room = Math.min(QUEUE_PER_TICK, ap.per_day - Number(n));
  if (room <= 0) return 0;
  // People who left their email on your websites come first: found businesses would otherwise use up the day's room every day.
  let queued = 0; const budget = { left: VERIFY_PER_TICK };
  if (ap.web_leads && !port25Blocked()) { queued = await queueWebLeads(ap, camp, room, budget); room -= queued; }
  if (room <= 0) return queued;
  const cats = fromJson(ap.categories, []).filter((k) => k !== 'custom');
  const custom = fromJson(ap.categories, []).includes('custom') && ap.keyword ? String(ap.keyword).trim().toLowerCase() : null;
  const leads = await db('found_leads as l').join('lead_searches as s', 's.id', 'l.search_id')
    .where({ 'l.org_id': ap.org_id }).whereNull('l.outreach').whereNull('l.autopilot_id').whereNot('l.status', 'ignored')
    .where((w) => w.whereNull('l.verify_after').orWhere('l.verify_after', '<=', now()))
    .where((w) => {
      w.where('s.autopilot_id', ap.id);
      // Businesses found in Lead finder by hand, of this autopilot's business types (any district).
      if (ap.use_manual !== false && ap.use_manual !== 0) w.orWhere((m) => m.whereNull('s.autopilot_id').where((k) => {
        if (cats.length) k.whereIn('s.category', cats);
        if (custom) k.orWhere((x) => x.where('s.category', 'custom').whereRaw('lower(trim(s.keyword)) = ?', [custom]));
        if (!cats.length && !custom) k.whereRaw('1 = 0');
      }));
    })
    .whereNotNull('l.crawled_at').whereNotNull('l.emails').where('l.emails', '<>', '[]')
    .orderBy('l.created_at').limit(QUEUE_PER_TICK * 2).select('l.*');
  for (const l of leads) {
    if (room <= 0 || port25Blocked()) break;
    const mark = (outreach, extra = {}) => db('found_leads').where({ id: l.id }).update({ outreach, autopilot_id: ap.id, verify_after: null, ...extra });
    const found = fromJson(l.emails, []);
    const cands = [...new Set(found.map((e) => String(e.email || '').trim().toLowerCase()).filter((e) => EMAIL.test(e)))];
    if (!cands.length) { await mark('skipped_bad_email'); continue; }
    if (await db('contacts').where({ org_id: ap.org_id, email_opt_out: true }).whereIn(db.raw('lower(email)'), cands).first('id')) { await mark('skipped_unsubscribed'); continue; }
    // Emailed before by an autopilot, or by any email campaign (e.g. a hand-made campaign to Lead finder businesses).
    const emailed = await db('email_campaign_recipients as r').join('email_campaigns as c', 'c.id', 'r.campaign_id')
      .where({ 'r.org_id': ap.org_id }).whereIn('r.email', cands).where((w) => w.whereNotNull('c.autopilot_id').orWhere('r.status', 'sent')).first('r.id');
    if (emailed) { await mark('skipped_emailed'); continue; }
    const existing = await db('contacts').where({ org_id: ap.org_id }).whereIn(db.raw('lower(email)'), cands).where((w) => w.whereNull('source').orWhereNot('source', 'lead_finder')).first('id', 'source')
      || await db('contacts').where({ org_id: ap.org_id }).whereIn(db.raw('lower(email)'), cands).first('id', 'source');
    if (existing && existing.source !== 'lead_finder') { await mark('skipped_customer', { status: 'added', contact_id: existing.id }); continue; }
    // Verified addresses only: the first of the business's addresses whose mailbox exists.
    let email = null; let waiting = false; let risky = false; let outOfBudget = false;
    for (const e of cands) {
      const kept = (await verificationsOf([e]))[e];
      const fresh = kept && (kept.status === 'unknown' ? kept.tries >= MAX_TRIES || Date.now() - Date.parse(kept.checked_at) < KEEP.unknown * DAY : Date.now() - Date.parse(kept.checked_at) < KEEP[kept.status] * DAY);
      if (!fresh && budget.left <= 0) { outOfBudget = true; break; }
      const v = fresh ? kept : await verifyEmail(e);
      if (!fresh) budget.left--;
      if (v.status === 'valid') { email = e; break; }
      if (v.status === 'risky' || (v.status === 'unknown' && v.tries >= MAX_TRIES)) risky = true;
      else if (v.status === 'unknown') waiting = true;
      if (port25Blocked()) break;
    }
    if (!email) {
      if (outOfBudget || port25Blocked()) break; // the rest next minute
      if (waiting) { await db('found_leads').where({ id: l.id }).update({ verify_after: new Date(Date.now() + KEEP.unknown * DAY).toISOString() }); continue; }
      await mark(risky ? 'skipped_unverified' : 'skipped_invalid_email'); continue;
    }
    // The verified address first: it is the one the contact gets and the one shown.
    if (cands[0] !== email) await db('found_leads').where({ id: l.id }).update({ emails: toJson([...found.filter((x) => String(x.email).toLowerCase() === email), ...found.filter((x) => String(x.email).toLowerCase() !== email)]) });
    if (l.status !== 'added') await addToContacts(ap.org_id, [l.id], { website_id: ap.website_id || null });
    const contactId = (await db('found_leads').where({ id: l.id }).first('contact_id'))?.contact_id || existing?.id || null;
    try {
      await db('email_campaign_recipients').insert({ id: uuid(), org_id: ap.org_id, campaign_id: camp.id, contact_id: contactId, email, name: l.name, status: 'queued', created_at: now() });
    } catch { await mark('skipped_emailed'); continue; } // same address twice in this campaign
    await db('email_campaigns').where({ id: camp.id }).increment('total_count', 1);
    await mark('queued');
    queued++; room--;
  }
  await noteBlocked(ap);
  return queued;
}

/** New leads from your websites (chat visitors who left their email), an hour after they came in, within the room left today. */
async function queueWebLeads(ap, camp, room, budget) {
  const retryFrom = new Date(Date.now() - KEEP.unknown * DAY).toISOString();
  const q = db('contacts as c').where({ 'c.org_id': ap.org_id }).whereNotNull('c.email').where('c.email', '<>', '')
    .where((w) => w.whereNull('c.source').orWhereNot('c.source', 'lead_finder'))
    .where((w) => w.whereNull('c.email_opt_out').orWhere('c.email_opt_out', false))
    .modify((x) => { if (!ap.web_leads_all) x.where((w) => w.whereNull('c.stage').orWhereNotIn('c.stage', ['won', 'lost'])).where('c.created_at', '>=', ap.web_leads_since || now()); })
    .where('c.created_at', '<=', new Date(Date.now() - WEB_WAIT).toISOString())
    .whereNotExists(db('email_campaign_recipients as r').where('r.org_id', ap.org_id).whereRaw('r.email = lower(c.email)'))
    // Not verified as existing (or no answer yet, asked again after a while): left out.
    .whereNotExists(db('email_verifications as v').whereRaw('v.email = lower(c.email)').where((w) => w.whereIn('v.status', ['invalid', 'risky'])
      .orWhere((u) => u.where('v.status', 'unknown').where((x) => x.where('v.tries', '>=', MAX_TRIES).orWhere('v.checked_at', '>', retryFrom)))))
    .orderBy('c.created_at').limit(room + VERIFY_PER_TICK).select('c.id', 'c.name', 'c.email'); // more than the room: some will not be real
  if (ap.web_leads === '*') q.whereNotNull('c.website_id'); else q.where('c.website_id', ap.web_leads);
  let n = 0;
  for (const c of await q) {
    const email = String(c.email).trim().toLowerCase();
    if (!EMAIL.test(email)) continue;
    if (n >= room || port25Blocked() || budget.left <= 0) break;
    const kept = (await verificationsOf([email]))[email];
    if (!(kept?.status === 'valid' && Date.now() - Date.parse(kept.checked_at) < KEEP.valid * DAY)) {
      budget.left--;
      if ((await verifyEmail(email)).status !== 'valid') continue; // verified addresses only
    }
    try { await db('email_campaign_recipients').insert({ id: uuid(), org_id: ap.org_id, campaign_id: camp.id, contact_id: c.id, email, name: c.name, status: 'queued', created_at: now() }); }
    catch { continue; }
    await db('email_campaigns').where({ id: camp.id }).increment('total_count', 1);
    n++;
  }
  return n;
}

const BLOCKED = 'Waiting: this server cannot check mailboxes, because its outgoing port 25 is blocked (most VPS providers block it). Only verified addresses are emailed, so nothing new is queued: ask your VPS provider to open outgoing port 25. Checks try again every 30 minutes.';
/** Says on the autopilot when mailboxes cannot be checked from this server, and clears it once they can. */
async function noteBlocked(ap) {
  const cur = (await db('lead_autopilots').where({ id: ap.id }).first('last_error'))?.last_error;
  if (port25Blocked() && cur !== BLOCKED) await db('lead_autopilots').where({ id: ap.id }).update({ last_error: BLOCKED });
  else if (!port25Blocked() && cur === BLOCKED) await db('lead_autopilots').where({ id: ap.id }).update({ last_error: null });
}

/** One step of one autopilot: keep a search going, queue what was found. */
/** Amazon SES reviews an account at 5% bounces and may stop it at 10%: an autopilot that reaches 5% (of at least 40 emails since it last started) pauses itself. */
export const BOUNCE_LIMIT = 0.05; const BOUNCE_MIN = 40;
async function bounceGuard(ap) {
  if (!ap.campaign_id) return false;
  const from = fromJson(ap.state, {}).bounce_from || ap.created_at;
  const [r] = await db('email_campaign_recipients').where({ campaign_id: ap.campaign_id, status: 'sent' }).where('sent_at', '>=', from)
    .count({ sent: '*' }).sum({ bounced: db.raw("case when bounce_type = 'permanent' or complained_at is not null then 1 else 0 end") });
  const sent = num(r?.sent); const bounced = num(r?.bounced);
  if (sent < BOUNCE_MIN || bounced / sent < BOUNCE_LIMIT) return false;
  await setAutopilotState(ap.org_id, ap.id, 'pause');
  await db('lead_autopilots').where({ id: ap.id }).update({ last_error: `Paused by itself: ${Math.round((bounced / sent) * 1000) / 10}% of its emails bounced or were marked as spam (${bounced} of ${sent}). Amazon SES reviews accounts at 5% and may stop sending at 10%. Many addresses published on websites are old: check the bounces, then Resume.` });
  return true;
}
async function step(ap) {
  if (await bounceGuard(ap)) return 0;
  const box = await db('integrations').where({ org_id: ap.org_id, type: MAILBOX, id: ap.mailbox_id }).first('id');
  if (!box) return db('lead_autopilots').where({ id: ap.id }).update({ last_error: 'The mailbox it sends from was removed. Edit the autopilot and choose another.', updated_at: now() });
  await ensureCampaign(ap);
  const active = await db('lead_searches').where({ org_id: ap.org_id, autopilot_id: ap.id }).whereIn('status', ['running', 'paused']).first('id');
  if (!active) await nextSearch(ap);
  return queueLeads(ap);
}

let ticking = false;
/** Every running autopilot, one step each. */
export async function runLeadAutopilotTick() {
  if (ticking) return; ticking = true;
  try {
    for (const ap of await db('lead_autopilots').where({ status: 'running' })) {
      try { await step(ap); } catch (e) {
        console.error('[lead autopilot]', ap.id, e.message);
        await db('lead_autopilots').where({ id: ap.id }).update({ last_error: clip(e.message, 500), updated_at: now() });
      }
    }
  } finally { ticking = false; }
}
let timer = null;
function kick() { if (timer && !config.isTest) setTimeout(() => runLeadAutopilotTick().catch((e) => console.error('[lead autopilot]', e.message)), 3000).unref(); }
export function startLeadAutopilot() {
  if (timer || config.isTest) return;
  timer = setInterval(() => runLeadAutopilotTick().catch((e) => console.error('[lead autopilot]', e.message)), 60000);
  timer.unref();
}

// ------------------------------------------------------------------ dashboard
const num = (x) => Number(x || 0);
/** How many of a campaign's recipients wrote back (an email, chat or message from that address after the email was sent). */
async function replyCount(campaignId) {
  const [r] = await db('email_campaign_recipients as r').join('visitors as v', 'v.org_id', 'r.org_id').whereRaw('lower(v.email) = r.email')
    .join('conversations as c', 'c.visitor_id', 'v.id').join('messages as m', 'm.conversation_id', 'c.id')
    .where({ 'r.campaign_id': campaignId, 'r.status': 'sent', 'm.sender_type': 'visitor' }).whereRaw('m.created_at >= r.sent_at').countDistinct({ n: 'r.email' });
  return num(r?.n);
}
async function statsOf(ap) {
  const searches = await db('lead_searches').where({ org_id: ap.org_id, autopilot_id: ap.id }).orderBy('created_at', 'desc');
  const ids = searches.map((s) => s.id);
  const [leads] = ids.length ? await db('found_leads').whereIn('search_id', ids).count({ n: '*' })
    .sum({ read: db.raw('case when crawled_at is null then 0 else 1 end') }).sum({ with_email: db.raw("case when emails is not null and emails <> '[]' then 1 else 0 end") }) : [{}];
  const mine = (q) => q.where((w) => { w.where('autopilot_id', ap.id); if (ids.length) w.orWhereIn('search_id', ids); });
  const outreach = Object.fromEntries((await mine(db('found_leads')).whereNotNull('outreach').select('outreach').count({ n: '*' }).groupBy('outreach')).map((r) => [r.outreach, num(r.n)]));
  // Businesses it took from Lead finder searches made by hand.
  const fromManual = num((await db('found_leads').where({ autopilot_id: ap.id, outreach: 'queued' }).modify((q) => { if (ids.length) q.whereNotIn('search_id', ids); }).count({ n: '*' }))[0].n);
  const camp = ap.campaign_id ? await db('email_campaigns').where({ id: ap.campaign_id }).first() : null;
  let rec = {}; let sent24 = 0; let queued24 = 0; let unsub = 0; let replies = 0;
  if (camp) {
    rec = Object.fromEntries((await db('email_campaign_recipients').where({ campaign_id: camp.id }).select('status').count({ n: '*' }).groupBy('status')).map((r) => [r.status, num(r.n)]));
    const dayAgo = new Date(Date.now() - DAY).toISOString();
    sent24 = num((await db('email_campaign_recipients').where({ campaign_id: camp.id, status: 'sent' }).where('sent_at', '>=', dayAgo).count({ n: '*' }))[0].n);
    queued24 = num((await db('email_campaign_recipients').where({ campaign_id: camp.id }).where('created_at', '>=', dayAgo).count({ n: '*' }))[0].n);
    unsub = num((await db('email_campaign_recipients as r').join('contacts as c', 'c.id', 'r.contact_id').where({ 'r.campaign_id': camp.id, 'r.status': 'sent', 'c.email_opt_out': true }).count({ n: '*' }))[0].n);
    replies = await replyCount(camp.id);
  }
  const tr = await trackingCounts(camp?.id);
  const st = { next: 0, round: 1, ...fromJson(ap.state, {}) }; const pairs = pairsOf(ap);
  const cur = searches.find((s) => ['running', 'paused'].includes(s.status));
  let current = null;
  if (cur) {
    const [c] = await db('found_leads').where({ search_id: cur.id }).count({ n: '*' }).sum({ read: db.raw('case when crawled_at is null then 0 else 1 end') }).sum({ with_email: db.raw("case when emails is not null and emails <> '[]' then 1 else 0 end") });
    current = { id: cur.id, label: `${CATEGORIES[cur.category]?.label || cur.category} · ${AREAS[cur.area] || cur.area}`, status: cur.status, found: num(c?.n), read: num(c?.read), with_email: num(c?.with_email), last_error: cur.last_error };
  }
  const nextPair = st.next < pairs.length ? pairs[st.next] : null;
  return {
    campaign: camp ? { id: camp.id, status: camp.status, last_error: camp.last_error } : null,
    round: { number: st.round, done_pairs: Math.min(st.next, pairs.length) - (cur ? 1 : 0), total_pairs: pairs.length, started_at: st.round_started_at || null,
      done_at: st.round_done_at || null, next_round_at: st.round_done_at ? new Date(Date.parse(st.round_done_at) + ap.repeat_days * DAY).toISOString() : null,
      next_search: nextPair ? `${CATEGORIES[nextPair[0]]?.label} · ${AREAS[nextPair[1]]}` : null },
    current, searches: searches.length,
    found: num(leads?.n), read: num(leads?.read), with_email: num(leads?.with_email),
    queued: num(rec.queued), sent: num(rec.sent), failed: num(rec.failed), sent_24h: sent24, queued_24h: queued24, unsubscribed: unsub, replies, ...tr, from_lead_finder: fromManual,
    from_websites: camp ? num((await db('email_campaign_recipients as r').join('contacts as c', 'c.id', 'r.contact_id').where({ 'r.campaign_id': camp.id }).where((w) => w.whereNull('c.source').orWhereNot('c.source', 'lead_finder')).count({ n: '*' }))[0].n) : 0,
    skipped: Object.fromEntries(Object.entries(outreach).filter(([k]) => k.startsWith('skipped_'))),
  };
}
const pub = (ap) => ({ ...ap, use_manual: ap.use_manual !== false && ap.use_manual !== 0, web_leads_all: !!ap.web_leads_all, categories: fromJson(ap.categories, []), areas: fromJson(ap.areas, []), state: fromJson(ap.state, {}) });
export async function getAutopilot(orgId, id) { const ap = await row(orgId, id); return { ...pub(ap), stats: await statsOf(ap) }; }

/** The whole page: Amazon SES status, every autopilot with its numbers, emails sent per day (last 14 days). */
export async function overview(orgId) {
  const aps = await db('lead_autopilots').where({ org_id: orgId }).orderBy('created_at');
  const list = []; for (const ap of aps) list.push({ ...pub(ap), stats: await statsOf(ap) });
  const ses = await getSesSettings(orgId);
  const campIds = (await db('email_campaigns').where({ org_id: orgId }).whereNotNull('autopilot_id').select('id')).map((c) => c.id);
  const since = new Date(Date.now() - 13 * DAY).toISOString().slice(0, 10);
  const perDay = campIds.length ? Object.fromEntries((await db('email_campaign_recipients').whereIn('campaign_id', campIds).where({ status: 'sent' }).where('sent_at', '>=', since)
    .select(db.raw('substr(sent_at, 1, 10) as day')).count({ n: '*' }).groupBy(db.raw('substr(sent_at, 1, 10)'))).map((r) => [r.day, num(r.n)])) : {};
  const daily = Array.from({ length: 14 }, (_, i) => { const d = new Date(Date.now() - (13 - i) * DAY).toISOString().slice(0, 10); return { day: d, sent: perDay[d] || 0 }; });
  const sum = (k) => list.reduce((t, a) => t + a.stats[k], 0);
  return {
    ses: ses.configured ? { configured: true, active: ses.is_active && ses.use_for_campaigns !== false, region: ses.region, bounced: num(ses.bounced_count), complaints: num(ses.complaint_count),
      feedback: !!ses.sns_confirmed_at, last_error: ses.last_error || null } : { configured: false },
    mailboxes: (await db('integrations').where({ org_id: orgId, type: MAILBOX }).select('id', 'config', 'is_active')).map((m) => { const c = fromJson(m.config, {}); return { id: m.id, email: c.email, display_name: c.display_name || null, is_active: !!m.is_active }; }),
    google: !!(await db('integrations').where({ org_id: orgId, type: 'google_places', is_active: true }).first('id')),
    categories: Object.entries(CATEGORIES).map(([k, v]) => ({ key: k, label: v.label })), areas: Object.entries(AREAS).map(([k, v]) => ({ key: k, label: v })), sources: SOURCES,
    totals: { found: sum('found'), with_email: sum('with_email'), sent: sum('sent'), queued: sum('queued'), failed: sum('failed'), replies: sum('replies'), unsubscribed: sum('unsubscribed'), sent_24h: sum('sent_24h'),
      delivered: sum('delivered'), bounced: sum('bounced'), complained: sum('complained'), opened: sum('opened'), clicked: sum('clicked') },
    daily, autopilots: list,
  };
}

/** The businesses an autopilot found, with what happened to each (newest first). */
export async function activity(orgId, id, { filter = '' } = {}) {
  const ap = await row(orgId, id);
  const q = db('found_leads as l').join('lead_searches as s', 's.id', 'l.search_id').where({ 'l.org_id': orgId }).where((w) => w.where('s.autopilot_id', ap.id).orWhere('l.autopilot_id', ap.id))
    .orderBy('l.created_at', 'desc').limit(300).select('l.id', 'l.name', 'l.kind', 'l.city', 'l.website', 'l.host', 'l.emails', 'l.phone', 'l.outreach', 'l.contact_id', 'l.crawled_at', 'l.crawl_error', 'l.created_at', 's.category', 's.area', 's.autopilot_id as search_autopilot');
  if (filter === 'emailed') q.where('l.outreach', 'queued');
  else if (filter === 'skipped') q.where('l.outreach', 'like', 'skipped_%');
  else if (filter === 'no_email') q.whereNotNull('l.crawled_at').where((w) => w.whereNull('l.emails').orWhere('l.emails', '[]'));
  else if (filter === 'reading') q.whereNull('l.crawled_at');
  const leads = await q;
  const emails = leads.map((l) => String(fromJson(l.emails, [])[0]?.email || '').toLowerCase()).filter(Boolean);
  const ver = await verificationsOf(emails);
  const rec = ap.campaign_id && emails.length ? Object.fromEntries((await db('email_campaign_recipients').where({ campaign_id: ap.campaign_id }).whereIn('email', emails).select('email', 'status', 'error', 'sent_at', 'ses_message_id', ...TRACK_COLS)).map((r) => [r.email, r])) : {};
  const replied = new Set();
  const sentTo = Object.values(rec).filter((r) => r.status === 'sent');
  if (sentTo.length) {
    const rows = await db('messages as m').join('conversations as c', 'c.id', 'm.conversation_id').join('visitors as v', 'v.id', 'c.visitor_id')
      .where({ 'c.org_id': orgId, 'm.sender_type': 'visitor' }).whereIn(db.raw('lower(v.email)'), sentTo.map((r) => r.email)).select(db.raw('lower(v.email) as email')).max({ at: 'm.created_at' }).groupBy(db.raw('lower(v.email)'));
    for (const r of rows) if (r.at >= rec[r.email].sent_at) replied.add(r.email);
  }
  return leads.map((l) => {
    const email = String(fromJson(l.emails, [])[0]?.email || '').toLowerCase() || null; const r = email ? rec[email] : null;
    return { id: l.id, name: l.name, kind: l.kind, city: l.city, website: l.website, host: l.host, phone: l.phone, email, found_on: fromJson(l.emails, [])[0]?.found_on || null,
      search: `${CATEGORIES[l.category]?.label || l.category} · ${AREAS[l.area] || l.area}${l.search_autopilot ? '' : ' · from Lead finder'}`, by_hand: !l.search_autopilot, contact_id: l.contact_id, created_at: l.created_at,
      verify: email && ver[email] ? { status: ver[email].status, label: VERIFY_LABEL[ver[email].status], reason: ver[email].reason, checked_at: ver[email].checked_at } : null,
      reading: !l.crawled_at, crawl_error: l.crawl_error, outreach: l.outreach, outreach_label: OUTREACH[l.outreach] || null,
      send: r ? { status: r.status, error: r.error, sent_at: r.sent_at, via_ses: !!r.ses_message_id, ...Object.fromEntries(TRACK_COLS.map((k) => [k, r[k] ?? null])) } : null, replied: email ? replied.has(email) : false };
  });
}
