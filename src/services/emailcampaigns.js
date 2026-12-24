import { config } from '../config.js';
import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid, hmacHex, safeEqual } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { friendly } from './email.js';
import { smtpTransport } from './emailinbox.js';
import { sesForCampaigns, sesTransport, sesFriendly, recordSesError } from './ses.js';
import { trackHtml, tagText, trackingCounts, TRACK_COLS } from './emailtracking.js';
import { verifyEmail, verificationsOf, recentlyValid } from '../lib/emailverify.js';
import { normalizeAudience } from './wacampaigns.js';

/**
 * Email marketing: one message to the chosen contacts, sent from a connected mailbox (Integrations > Email inboxes) over its SMTP.
 * Sending runs in the background at the campaign's pace (per hour), so the mail server does not block the account for spam.
 * Every email has an unsubscribe link (and List-Unsubscribe headers); people who unsubscribe are never emailed again.
 * When the workspace has connected Amazon SES (ses.js), campaigns go out through SES instead, still from the mailbox's address.
 */
const MAILBOX = 'email_inbox';
const PER_TICK = 10; // at most this many emails per campaign per tick (every 20 seconds)
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ------------------------------------------------------------------ unsubscribe links
const sign = (orgId, email) => hmacHex(config.jwtSecret, `unsub:${orgId}:${email}`).slice(0, 32);
export const unsubscribeToken = (orgId, email) => Buffer.from(`${orgId}:${email}`).toString('base64url') + '.' + sign(orgId, email);
export const unsubscribeUrl = (orgId, email) => `${config.appUrl}/unsubscribe/${unsubscribeToken(orgId, email)}`;
/** Opt the address out in this workspace. Returns the address, or null when the link is not valid. */
export async function unsubscribe(token) {
  const [data, sig] = String(token || '').split('.');
  let orgId; let email;
  try { [orgId, email] = Buffer.from(data || '', 'base64url').toString().split(/:(.*)/s); } catch { return null; }
  if (!orgId || !email || !sig || !safeEqual(sig, sign(orgId, email))) return null;
  await db('contacts').where({ org_id: orgId }).whereRaw('lower(email) = ?', [email]).update({ email_opt_out: true, email_opt_out_at: now() });
  return email;
}

// ------------------------------------------------------------------ audience
/** The usual filters, plus contact_ids: only these contacts (e.g. the businesses picked in Lead finder), and proven: only addresses known to work from earlier campaigns. */
export function normalizeEmailAudience(input = {}) {
  const ids = [...new Set((Array.isArray(input.contact_ids) ? input.contact_ids : []).map((x) => String(x).trim()).filter(Boolean))].slice(0, 5000);
  return { ...normalizeAudience(input), ...(ids.length ? { contact_ids: ids } : {}), ...(input.proven === true ? { proven: true } : {}) };
}
/**
 * Addresses of this workspace's earlier campaigns (Lead autopilot's too) that are safe to email again: verified (the mail
 * server confirmed the mailbox) or delivered by Amazon SES, and never bounced, marked as spam or found not to exist.
 */
export async function provenEmails(orgId) {
  const rows = await db('email_campaign_recipients').where({ org_id: orgId }).select('email', 'delivered_at', 'bounced_at', 'complained_at');
  const seen = new Map(); // address -> { delivered, bad }
  for (const r of rows) {
    const email = String(r.email).trim().toLowerCase(); const e = seen.get(email) || { delivered: false, bad: false };
    if (r.delivered_at) e.delivered = true;
    if (r.bounced_at || r.complained_at) e.bad = true;
    seen.set(email, e);
  }
  const checked = await verificationsOf([...seen.keys()]);
  return new Set([...seen].filter(([email, e]) => !e.bad && checked[email]?.status !== 'invalid' && (e.delivered || checked[email]?.status === 'valid')).map(([email]) => email));
}
/** Contacts with an email address matching the filters, who have not unsubscribed. One entry per address. */
export async function buildAudience(orgId, input = {}) {
  const a = normalizeEmailAudience(input);
  const q = db('contacts').where({ org_id: orgId }).whereNotNull('email').where('email', '!=', '');
  if (a.contact_ids) q.whereIn('id', a.contact_ids);
  if (a.website_ids.length) q.whereIn('website_id', a.website_ids);
  if (a.stages.length) q.whereIn(db.raw("coalesce(stage, 'new')"), a.stages);
  if (a.sources.length) q.whereIn(db.raw("coalesce(source, 'direct')"), a.sources);
  const rows = await q.select('id', 'name', 'email', 'tags', 'email_opt_out', 'website_id', 'stage', 'source').orderBy('created_at', 'desc');
  const blocked = new Set((await db('contacts').where({ org_id: orgId, email_opt_out: true }).select('email')).map((r) => String(r.email || '').toLowerCase()));
  const tags = a.tags.map((t) => t.toLowerCase()); const exclude = new Set(a.exclude);
  const proven = a.proven ? await provenEmails(orgId) : null;
  const out = new Map();
  for (const r of rows) {
    const email = String(r.email).trim().toLowerCase();
    if (r.email_opt_out || exclude.has(r.id) || !EMAIL.test(email) || blocked.has(email) || out.has(email) || (proven && !proven.has(email))) continue;
    if (tags.length && !fromJson(r.tags, []).some((t) => tags.includes(String(t).toLowerCase()))) continue;
    out.set(email, { contact_id: r.id, email, name: r.name || null, website_id: r.website_id || null, stage: r.stage || 'new', source: r.source || 'direct' });
  }
  return [...out.values()];
}

// ------------------------------------------------------------------ the email
const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const firstName = (n) => String(n || '').trim().split(/\s+/)[0] || '';
export const fill = (text, r) => String(text || '').replace(/\{business\}/g, String(r.name || '').trim() || 'there').replace(/\{name\}/g, firstName(r.name) || 'there').replace(/ +([!,.?])/g, '$1');
/** A designed email: the message is a whole HTML page (one of the ready designs, or pasted). */
export const isHtml = (body) => /^\s*(<!doctype html|<html[\s>]|<table[\s>])/i.test(String(body || ''));
/** The words of a designed email, for mail apps that show text only: headings and paragraphs on their own lines, links kept. */
export function htmlToText(html) {
  return String(html).replace(/<(head|style|script)[\s\S]*?<\/\1>/gi, '').replace(/<div style="display:none[^>]*>[\s\S]*?<\/div>/i, '')
    .replace(/<a\s[^>]*href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, t) => `${t.replace(/<[^>]+>/g, '').trim()} (${href})`)
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|h[1-6]|tr|div|li)>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
const fillHtml = (html, r) => String(html).replace(/\{(name|business)\}/g, (m) => esc(fill(m, r))).replace(/ +([!,.?])/g, '$1');
/** Text and HTML versions: paragraphs, links and *bold* as in WhatsApp, with the unsubscribe footer. A designed email is sent as it is, with the unsubscribe line under it.
 * A real recipient (r.id) also gets opens and clicks counted, and website links tagged with utm (emailtracking.js); a test email does not. */
export function buildMail(c, mailbox, brand, r) {
  const m = buildPlain(c, mailbox, brand, r);
  if (!r.id) return m;
  return { ...m, html: trackHtml(m.html, r.id, c.name), text: tagText(m.text, c.name) };
}
function buildPlain(c, mailbox, brand, r) {
  const unsub = unsubscribeUrl(c.org_id, r.email);
  if (isHtml(c.body)) {
    const page = fillHtml(c.body, r);
    const line = `<p style="margin:16px auto 24px;max-width:600px;text-align:center;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#6b7280">${esc(brand)} · <a href="${esc(unsub)}" style="color:#6b7280">Unsubscribe</a></p>`;
    return {
      from: { name: brand, address: mailbox.email }, to: r.name ? { name: r.name, address: r.email } : r.email,
      subject: fill(c.subject, r), text: `${htmlToText(page)}\n\n--\n${brand}\nUnsubscribe: ${unsub}`, html: /<\/body\s*>/i.test(page) ? page.replace(/<\/body\s*>/i, () => `${line}</body>`) : page + line,
      headers: { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    };
  }
  const body = fill(c.body, r);
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#1f2937;max-width:600px">${
    body.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px">${esc(p).replace(/(^|[\s(])\*(\S(?:[^*\n]*?\S)?)\*(?=$|[\s.,!?:;)])/gm, '$1<b>$2</b>').replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#0d9488">$1</a>').replace(/\n/g, '<br>')}</p>`).join('')
  }<p style="margin:24px 0 0;font-size:12px;color:#6b7280">${esc(brand)} · <a href="${esc(unsub)}" style="color:#6b7280">Unsubscribe</a></p></div>`;
  return {
    from: { name: brand, address: mailbox.email }, to: r.name ? { name: r.name, address: r.email } : r.email,
    subject: fill(c.subject, r), text: `${body}\n\n--\n${brand}\nUnsubscribe: ${unsub}`, html,
    headers: { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
}
/** How a campaign's emails leave: through Amazon SES when connected and the mailbox's domain is verified there, else the mailbox's own SMTP. */
async function delivery(orgId, mailbox) {
  const ses = await sesForCampaigns(orgId, mailbox.email || '');
  if (!ses) return { transport: await smtpTransport(mailbox), why: friendly, ses: null };
  const transport = await sesTransport(ses);
  const sendMail = (m) => transport.sendMail(ses.config_set ? { ...m, headers: { ...m.headers, 'X-SES-CONFIGURATION-SET': ses.config_set } } : m);
  return { transport: { sendMail, close: () => transport.close?.() }, why: sesFriendly, ses };
}
async function sender(orgId, mailboxId) {
  const row = await db('integrations').where({ org_id: orgId, type: MAILBOX, id: mailboxId }).first();
  if (!row) return null;
  const c = fromJson(row.config, {});
  const brand = c.display_name || (await db('organizations').where({ id: orgId }).first())?.name || c.email;
  return { row, c, brand };
}

// ------------------------------------------------------------------ campaigns
const pub = (c) => ({ ...c, audience: fromJson(c.audience, {}) });
async function campaignRow(orgId, id) {
  const c = await db('email_campaigns').where({ org_id: orgId, id }).first();
  if (!c) throw notFound('Campaign not found');
  return c;
}
// Lead autopilot campaigns have their own dashboard (leadautopilot.js), so they are not listed here.
export async function listCampaigns(orgId) { return (await db('email_campaigns').where({ org_id: orgId }).whereNull('autopilot_id').orderBy('created_at', 'desc').limit(200)).map(pub); }
export async function getCampaign(orgId, id) {
  const c = await campaignRow(orgId, id);
  const recipients = await db('email_campaign_recipients').where({ campaign_id: id }).orderBy('sent_at', 'desc').limit(1000).select('email', 'name', 'status', 'error', 'sent_at', 'ses_message_id', ...TRACK_COLS);
  for (const r of recipients) { r.via_ses = !!r.ses_message_id; delete r.ses_message_id; }
  return { ...pub(c), recipients, tracking: await trackingCounts(id) };
}

function cleanInput(input) {
  const out = { name: String(input.name || '').trim().slice(0, 200), subject: String(input.subject || '').trim().slice(0, 300), body: String(input.body || '').trim() };
  if (!out.subject) throw badRequest('Write the subject.');
  if (!out.body) throw badRequest('Write the message.');
  if (out.body.length > (isHtml(out.body) ? 100000 : 20000)) throw badRequest('The message is too long.');
  return out;
}

/** Send one test email to the user (not counted, no unsubscribe from the real list). */
export async function sendTest(orgId, input) {
  const to = String(input.to || '').trim().toLowerCase();
  if (!EMAIL.test(to)) throw badRequest('Enter the email address for the test.');
  const m = cleanInput(input); const s = await sender(orgId, input.mailbox_id);
  if (!s) throw badRequest('Choose the mailbox to send from.');
  const mail = buildMail({ ...m, org_id: orgId }, s.c, s.brand, { email: to, name: input.test_name || '' });
  const d = await delivery(orgId, s.c);
  try { await d.transport.sendMail({ ...mail, subject: `[TEST] ${mail.subject}` }); } catch (e) { throw badRequest(`Could not send: ${d.why(e)}`); }
  return { ok: true };
}

/** Create a campaign; with start it takes a snapshot of the audience and begins sending. */
export async function createCampaign(orgId, input, actor) {
  const m = cleanInput(input);
  if (!(await sender(orgId, input.mailbox_id))) throw badRequest('Choose the mailbox to send from.');
  const perHour = Math.min(Math.max(Number(input.per_hour) || 100, 10), 1000);
  const aud = normalizeEmailAudience(input);
  const c = { id: uuid(), org_id: orgId, mailbox_id: input.mailbox_id, name: m.name || m.subject.replace(/\{name\}[,!]?\s*/g, '').trim().slice(0, 200) || 'Email campaign', subject: m.subject, body: m.body, audience: toJson(aud), per_hour: perHour,
    status: 'draft', created_by: actor?.id || null, created_at: now(), updated_at: now() };
  await db('email_campaigns').insert(c);
  await audit({ orgId, actorId: actor?.id, action: 'email_campaign.created', targetType: 'email_campaign', targetId: c.id });
  return input.start ? startCampaign(orgId, c.id) : pub(c);
}
export async function startCampaign(orgId, id) {
  const c = await campaignRow(orgId, id);
  if (c.status !== 'draft') throw badRequest('This campaign has already started.');
  const people = await buildAudience(orgId, fromJson(c.audience, {}));
  if (!people.length) throw badRequest('No contacts with an email address match this audience.');
  for (let i = 0; i < people.length; i += 200) {
    await db('email_campaign_recipients').insert(people.slice(i, i + 200).map((p) => ({ id: uuid(), org_id: orgId, campaign_id: id, contact_id: p.contact_id, email: p.email, name: p.name, status: 'queued', created_at: now() })));
  }
  await db('email_campaigns').where({ id }).update({ status: 'sending', total_count: people.length, started_at: now(), updated_at: now() });
  return pub(await campaignRow(orgId, id));
}
export async function setCampaignState(orgId, id, action) {
  const c = await campaignRow(orgId, id);
  const to = { pause: c.status === 'sending' ? 'paused' : null, resume: c.status === 'paused' ? 'sending' : null, cancel: ['sending', 'paused', 'draft'].includes(c.status) ? 'cancelled' : null }[action];
  if (!to) throw badRequest(`Cannot ${action} a campaign that is ${c.status}.`);
  await db('email_campaigns').where({ id }).update({ status: to, ...(to === 'sending' ? { last_error: null } : {}), ...(to === 'cancelled' ? { finished_at: now() } : {}), updated_at: now() });
  return pub(await campaignRow(orgId, id));
}
export async function deleteCampaign(orgId, id) {
  const c = await campaignRow(orgId, id);
  if (c.status === 'sending') throw badRequest('Pause or cancel the campaign before deleting it.');
  await db('email_campaigns').where({ id }).delete();
}

// ------------------------------------------------------------------ background sending
const AUTH = /auth|login|credential|535|534|password/i;
// The hosting mail server's own limit (cPanel: "Domain x has exceeded the max emails per hour (100/100 (100%)) allowed").
// Not the recipient's fault: the email stays queued and the campaign waits, then carries on by itself.
const LIMIT = /exceeded the max|max(imum)? (emails|messages|defers)|per hour|rate ?limit|too many (messages|emails|recipients|connections)|sending limit|quota exceeded|try again later|throttling|maximum sending rate/i;
// Amazon SES: refusals that hit every email the same way (sender not verified, sandbox, account paused) pause the campaign.
const SES_STOP = /not verified|sending paused|account.*(paused|suspended)/i;
const LIMIT_WAIT = 20 * 60000; // retry after 20 minutes
const holdUntil = new Map(); // campaign id -> time it may send again
export const _clearHolds = () => holdUntil.clear(); // tests
let ticking = false;
/** Send the next emails of every running campaign, within its pace (emails in the last hour < per hour). */
export async function runEmailCampaignTick() {
  if (ticking) return; ticking = true;
  try {
    for (const c of await db('email_campaigns').where({ status: 'sending' })) {
      if ((holdUntil.get(c.id) || 0) > Date.now()) continue;
      // Lead autopilot emails businesses that never asked: only through Amazon SES (bounces and complaints handled), never the mailbox's own server.
      const fromEmail = c.autopilot_id ? fromJson((await db('integrations').where({ org_id: c.org_id, type: MAILBOX, id: c.mailbox_id }).first('config'))?.config, {}).email || '' : '';
      if (c.autopilot_id && !(await sesForCampaigns(c.org_id, fromEmail))) {
        const dom = fromEmail.split('@')[1];
        const wait = (await sesForCampaigns(c.org_id)) && dom
          ? `Waiting: connect Amazon SES for ${dom} (verify it in SES → Identities, then add it to Integrations → Amazon SES → Sender domains). Lead autopilot only sends through SES.`
          : 'Waiting: connect Amazon SES (Integrations → Amazon SES) and turn it on for campaigns. Lead autopilot only sends through SES.';
        if (c.last_error !== wait) await db('email_campaigns').where({ id: c.id }).update({ last_error: wait, updated_at: now() });
        continue;
      }
      if (c.autopilot_id && String(c.last_error || '').startsWith('Waiting: connect Amazon SES')) { c.last_error = null; await db('email_campaigns').where({ id: c.id }).update({ last_error: null }); }
      const s = await sender(c.org_id, c.mailbox_id);
      if (!s) { await db('email_campaigns').where({ id: c.id }).update({ status: 'paused', last_error: 'The mailbox of this campaign was removed.', updated_at: now() }); continue; }
      const hourAgo = new Date(Date.now() - 3600000).toISOString();
      const [{ n }] = await db('email_campaign_recipients').where({ campaign_id: c.id }).whereIn('status', ['sent', 'failed']).where('sent_at', '>=', hourAgo).count({ n: '*' });
      const room = Math.min(PER_TICK, c.per_hour - Number(n));
      if (room <= 0) continue;
      const batch = await db('email_campaign_recipients').where({ campaign_id: c.id, status: 'queued' }).limit(room);
      if (!batch.length) { if (!c.autopilot_id) await db('email_campaigns').where({ id: c.id }).update({ status: 'done', finished_at: now(), updated_at: now() }); continue; } // an autopilot's campaign stays open for the next businesses
      const { transport, why: whyOf, ses } = await delivery(c.org_id, s.c);
      for (const r of batch) {
        if ((await db('email_campaigns').where({ id: c.id }).first())?.status !== 'sending') break; // paused or cancelled meanwhile
        const optedOut = await db('contacts').where({ org_id: c.org_id, email_opt_out: true }).whereRaw('lower(email) = ?', [r.email]).first('id');
        if (optedOut) { await db('email_campaign_recipients').where({ id: r.id }).update({ status: 'failed', error: 'Unsubscribed', sent_at: now() }); await db('email_campaigns').where({ id: c.id }).increment('failed_count', 1); continue; }
        // Lead autopilot (cold email): verified addresses only (the mail server confirmed the mailbox). Anything else would
        // risk a bounce, which hurts the SES account. Usually answered from the check made when it was queued.
        if (c.autopilot_id && !(await recentlyValid(r.email))) {
          const v = await verifyEmail(r.email);
          if (v.status !== 'valid' && v.blocked) {
            holdUntil.set(c.id, Date.now() + 30 * 60000);
            await db('email_campaigns').where({ id: c.id }).update({ last_error: 'Waiting: this server cannot check mailboxes (outgoing port 25 is blocked), and Lead autopilot sends only to verified addresses. Ask your VPS provider to open outgoing port 25. Tried again in 30 minutes.', updated_at: now() });
            break;
          }
          if (v.status !== 'valid') { await db('email_campaign_recipients').where({ id: r.id }).update({ status: 'failed', error: `Not sent (email not verified): ${v.reason}`.slice(0, 500), sent_at: now() }); await db('email_campaigns').where({ id: c.id }).increment('failed_count', 1); continue; }
        }
        try {
          const info = await transport.sendMail(buildMail(c, s.c, s.brand, r));
          // Amazon SES answers "250 Ok <message id>": its delivered / bounced reports name that id.
          const sesId = ses ? String(info?.response || '').match(/^250 Ok (\S+)/i)?.[1] || null : null;
          await db('email_campaign_recipients').where({ id: r.id }).update({ status: 'sent', sent_at: now(), ses_message_id: sesId });
          holdUntil.delete(c.id);
          if (String(c.last_error || '').startsWith('Waiting:')) { c.last_error = null; await db('email_campaigns').where({ id: c.id }).update({ last_error: null }); }
          await db('email_campaigns').where({ id: c.id }).increment('sent_count', 1);
        } catch (e) {
          const why = whyOf(e);
          const raw = `${e.responseCode || ''} ${e.response || ''} ${e.message || ''}`;
          if (LIMIT.test(raw) || [421, 450, 451, 452, 454].includes(Number(e.responseCode))) {
            holdUntil.set(c.id, Date.now() + LIMIT_WAIT);
            await db('email_campaigns').where({ id: c.id }).update({ last_error: `Waiting: the mail server's sending limit was reached (${String(e.response || e.message || '').slice(0, 200)}). Sending continues by itself in 20 minutes.`.slice(0, 500), updated_at: now() });
            break;
          }
          // Lead autopilot runs by itself: while SES is in the sandbox (or the domain is not verified yet) it waits and tries again every hour, instead of stopping.
          if (c.autopilot_id && ses && /not verified/i.test(raw)) {
            holdUntil.set(c.id, Date.now() + 3600000);
            await db('email_campaigns').where({ id: c.id }).update({ last_error: `Waiting: Amazon SES refused (${String(e.response || e.message || '').slice(0, 160)}). While SES is in the sandbox it only sends to verified addresses: request production access in SES → Account dashboard. Tried again every hour; sending starts by itself once SES allows it.`.slice(0, 500), updated_at: now() });
            break;
          }
          if (AUTH.test(`${e.code || ''} ${e.responseCode || ''} ${e.message || ''}`) || e.code === 'ECONNECTION' || e.code === 'ETIMEDOUT' || (ses && SES_STOP.test(raw))) {
            if (ses) await recordSesError(ses.id, why);
            await db('email_campaigns').where({ id: c.id }).update({ status: 'paused', last_error: `Paused: ${why}`.slice(0, 500), updated_at: now() }); break;
          }
          await db('email_campaign_recipients').where({ id: r.id }).update({ status: 'failed', error: why.slice(0, 500), sent_at: now() });
          await db('email_campaigns').where({ id: c.id }).increment('failed_count', 1);
        }
      }
      transport.close?.();
    }
  } finally { ticking = false; }
}
let timer = null;
/** Background sending (web process only, not in tests). */
export function startEmailCampaigns() {
  if (timer || config.isTest) return;
  timer = setInterval(() => runEmailCampaignTick().catch((e) => console.error('[email campaigns]', e.message)), 20000);
  timer.unref();
}
