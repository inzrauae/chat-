import crypto from 'node:crypto';
import { config } from '../config.js';
import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid, randomString } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { bus } from '../lib/bus.js';
import { encryptSecret, decryptSecret } from './email.js';

/**
 * Won sales go back to the ads that brought them, so Google and Meta learn which clicks become customers.
 *  - Meta: each Won contact is sent once as a Purchase event (Conversions API) to the Pixel of the website it came from,
 *    matched by hashed email / phone / name and the Facebook click (fbclid). Meta accepts events up to 7 days old.
 *  - Google Ads: a conversions file (Google Click ID, time, value) that Google Ads downloads on a schedule.
 *    It lists Won contacts whose visit came from a Google ad click (gclid) in the last 90 days.
 */
const PIXEL = 'meta_capi';
const GOOGLE = 'google_ads_feed';
const GRAPH = () => `https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION || 'v24.0'}`;
const DAY = 86400000;

/** Requests "sent" to Meta while running tests. */
export const testOutbox = [];

async function graph(token, method, path, body) {
  if (config.isTest) {
    testOutbox.push({ method, path, body });
    if (token === 'bad-token') { const e = new Error('Invalid OAuth access token'); e.code = 190; throw e; }
    if (method === 'GET') return { id: path.split('/')[1]?.split('?')[0], name: 'Test Pixel' };
    return { events_received: body?.data?.length || 0, fbtrace_id: 'test' };
  }
  const res = await fetch(`${GRAPH()}${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) { const e = new Error(data.error?.error_user_msg || data.error?.message || `Meta API error ${res.status}`); e.code = data.error?.code; throw e; }
  return data;
}

// ------------------------------------------------------------------ matching data
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
/** Phone with country code, digits only (0771234567 → 94771234567), as Meta and Google ask. */
export function intlPhone(p) {
  const cc = config.whatsapp.countryCode;
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2); else if (d.startsWith('0')) d = cc + d.slice(1);
  return d.length >= 8 && d.length <= 15 ? d : '';
}
const param = (url, name) => { try { return new URL(url).searchParams.get(name) || null; } catch { return null; } };

/**
 * Ad clicks of these contacts: visits whose landing page carried a gclid or fbclid.
 * Returns { contactId: [{ website_id, at, gclid, fbclid }] } newest first.
 */
async function clicksOf(orgId, contactIds) {
  const out = {};
  if (!contactIds.length) return out;
  for (let i = 0; i < contactIds.length; i += 400) {
    const rows = await db('visits as v').join('visitors as r', 'r.id', 'v.visitor_id').where('v.org_id', orgId).whereIn('r.contact_id', contactIds.slice(i, i + 400))
      .where((q) => q.where('v.landing_url', 'like', '%gclid=%').orWhere('v.landing_url', 'like', '%fbclid=%'))
      .orderBy('v.created_at', 'desc').select('r.contact_id', 'v.website_id', 'v.created_at', 'v.landing_url');
    for (const r of rows) (out[r.contact_id] ||= []).push({ website_id: r.website_id, at: r.created_at, gclid: param(r.landing_url, 'gclid'), fbclid: param(r.landing_url, 'fbclid') });
  }
  return out;
}
/** The website each contact last visited (for contacts without an ad click or a saved website). */
async function visitorSites(contactIds) {
  if (!contactIds.length) return {};
  const rows = await db('visitors').whereIn('contact_id', contactIds).orderBy('last_seen_at', 'asc').select('contact_id', 'website_id');
  return Object.fromEntries(rows.map((r) => [r.contact_id, r.website_id])); // the latest wins
}
/** The latest click of a kind made before the sale and at most 90 days before it. */
const clickFor = (clicks, kind, wonAt) => (clicks || []).find((c) => c[kind] && c.at <= wonAt && Date.parse(wonAt) - Date.parse(c.at) <= 90 * DAY) || null;

// ------------------------------------------------------------------ settings
async function googleRow(orgId) { return db('integrations').where({ org_id: orgId, type: GOOGLE }).first(); }
const feedUrl = (token) => `${config.appUrl}/api/public/google-ads/${token}.csv`;
const publicPixel = (r, sites) => {
  const c = fromJson(r.config, {});
  return { id: r.id, website_id: r.website_id, website_name: r.website_id ? sites[r.website_id] || '—' : null, pixel_id: c.pixel_id, pixel_name: c.pixel_name || '',
    has_token: !!c.token_enc, last_error: c.last_error || null, last_sent_at: c.last_sent_at || null, sent: c.sent || 0, is_active: !!r.is_active };
};

/** Everything the Integrations card shows: the Google Ads file, the Pixels, and how the latest sales were reported. */
export async function overview(orgId) {
  const sites = Object.fromEntries((await db('websites').where({ org_id: orgId }).select('id', 'name')).map((w) => [w.id, w.name]));
  const g = await googleRow(orgId); const gc = fromJson(g?.config, {});
  const pixels = (await db('integrations').where({ org_id: orgId, type: PIXEL }).orderBy('created_at')).map((r) => publicPixel(r, sites));
  const won = await db('contacts').where({ org_id: orgId, stage: 'won' }).where('won_at', '>=', new Date(Date.now() - 90 * DAY).toISOString()).orderBy('won_at', 'desc').limit(200)
    .select('id', 'name', 'phone', 'email', 'website_id', 'won_at', 'deal_value', 'source', 'meta_sent_at', 'meta_error');
  const clicks = await clicksOf(orgId, won.map((c) => c.id));
  const shown = won.slice(0, 15);
  const visitSite = await visitorSites(shown.map((c) => c.id));
  const recent = shown.map((c) => {
    const gk = clickFor(clicks[c.id], 'gclid', c.won_at);
    const site = gk?.website_id || clickFor(clicks[c.id], 'fbclid', c.won_at)?.website_id || c.website_id || visitSite[c.id];
    const fresh = Date.now() - Date.parse(c.won_at) <= 7 * DAY;
    const meta = c.meta_sent_at ? 'sent' : c.meta_error ? 'error' : !pixelFor(pixels, site) ? 'no_pixel' : fresh ? 'waiting' : 'too_old';
    return { id: c.id, name: c.name || c.phone || c.email || 'Customer', won_at: c.won_at, deal_value: c.deal_value === null ? null : Number(c.deal_value), website_name: sites[site] || null,
      google: gk ? 'in_file' : 'no_click', meta, meta_error: c.meta_error || null, meta_sent_at: c.meta_sent_at };
  });
  return {
    google: { ready: !!gc.token, feed_url: gc.token ? feedUrl(gc.token) : null, conversion_name: gc.conversion_name || 'Won sale', currency: gc.currency || 'LKR',
      in_file: won.filter((c) => clickFor(clicks[c.id], 'gclid', c.won_at)).length },
    pixels, recent, won_90d: won.length,
  };
}
const pixelFor = (pixels, websiteId) => pixels.find((p) => p.is_active && p.website_id && p.website_id === websiteId) || pixels.find((p) => p.is_active && !p.website_id) || null;

/** Turn on the Google Ads file (a secret link) and choose the conversion name / currency. `newLink` replaces the link. */
export async function saveGoogle(orgId, { conversion_name, currency, newLink }, actor) {
  const g = await googleRow(orgId); const prev = fromJson(g?.config, {});
  const c = { ...prev, conversion_name: (conversion_name ?? prev.conversion_name ?? 'Won sale').trim() || 'Won sale', currency: (currency || prev.currency || 'LKR').toUpperCase(),
    token: !prev.token || newLink ? randomString(40) : prev.token };
  if (g) await db('integrations').where({ id: g.id }).update({ config: toJson(c), is_active: true, updated_at: now() });
  else await db('integrations').insert({ id: uuid(), org_id: orgId, type: GOOGLE, config: toJson(c), is_active: true, created_at: now() });
  await audit({ orgId, actorId: actor.id, action: 'integration.google_ads_feed_saved', targetType: 'integration', meta: { newLink: !!newLink } });
  return (await overview(orgId)).google;
}
export async function deleteGoogle(orgId, actor) {
  await db('integrations').where({ org_id: orgId, type: GOOGLE }).delete();
  await audit({ orgId, actorId: actor.id, action: 'integration.google_ads_feed_removed', targetType: 'integration' });
}

/**
 * The file Google Ads downloads (Goals → Conversions → Uploads → Schedules, source HTTPS).
 * Times are Sri Lanka time; Google skips rows it already has, so the file can list the same sale every day.
 */
export async function googleFile(token, websiteId) {
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(String(token || ''))) return null;
  const g = await db('integrations').where({ type: GOOGLE, is_active: true }).where('config', 'like', `%"token":"${token}"%`).first();
  const c = fromJson(g?.config, {});
  if (!g || c.token !== token) return null;
  const won = await db('contacts').where({ org_id: g.org_id, stage: 'won' }).where('won_at', '>=', new Date(Date.now() - 90 * DAY).toISOString()).orderBy('won_at').select('id', 'won_at', 'deal_value');
  const clicks = await clicksOf(g.org_id, won.map((x) => x.id));
  const cell = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lk = (iso) => new Date(Date.parse(iso) + 330 * 60000).toISOString().slice(0, 19).replace('T', ' '); // UTC+05:30
  const lines = ['Parameters:TimeZone=+0530', 'Google Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency'];
  const seen = new Set();
  for (const w of won) {
    const k = clickFor(clicks[w.id], 'gclid', w.won_at);
    if (!k || seen.has(k.gclid) || (websiteId && k.website_id !== websiteId)) continue;
    seen.add(k.gclid);
    lines.push([k.gclid, c.conversion_name || 'Won sale', lk(w.won_at), w.deal_value === null ? '' : Number(w.deal_value), c.currency || 'LKR'].map(cell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** Add or change a Meta Pixel (one per website, or one for all websites). The token is checked with Meta first. */
export async function savePixel(orgId, input, actor, id = null) {
  const existing = id ? await db('integrations').where({ org_id: orgId, type: PIXEL, id }).first() : null;
  if (id && !existing) throw notFound('Pixel not found');
  const prev = fromJson(existing?.config, {});
  const pixelId = String(input.pixel_id || prev.pixel_id || '').trim();
  if (!/^\d{8,20}$/.test(pixelId)) throw badRequest('Enter the Pixel ID (digits only) from Meta Events Manager → Data sources.');
  const websiteId = input.website_id === undefined ? existing?.website_id || null : input.website_id || null;
  if (websiteId && !(await db('websites').where({ org_id: orgId, id: websiteId }).first())) throw badRequest('Choose one of your websites');
  const clash = (await db('integrations').where({ org_id: orgId, type: PIXEL })).find((r) => r.id !== id && (r.website_id || null) === websiteId);
  if (clash) throw badRequest(websiteId ? 'This website already has a Pixel. Edit that one instead.' : 'A Pixel for all websites is already added. Edit that one instead.');
  const token = input.access_token?.trim() || decryptSecret(prev.token_enc);
  if (!token) throw badRequest('Paste the Conversions API access token.');
  let info;
  try { info = await graph(token, 'GET', `/${pixelId}?fields=id,name`); } catch (e) { throw badRequest(`Meta did not accept this token for Pixel ${pixelId}: ${e.message}`); }
  const c = { ...prev, pixel_id: pixelId, pixel_name: info?.name || '', token_enc: encryptSecret(token), last_error: null, verified_at: now() };
  const row = { config: toJson(c), website_id: websiteId, is_active: true, updated_at: now() };
  if (existing) await db('integrations').where({ id }).update(row);
  else { id = uuid(); await db('integrations').insert({ id, org_id: orgId, type: PIXEL, ...row, created_at: now() }); }
  await audit({ orgId, actorId: actor.id, action: 'integration.meta_pixel_saved', targetType: 'integration', targetId: id, meta: { pixel_id: pixelId } });
  kick();
  return id;
}
export async function deletePixel(orgId, id, actor) {
  const n = await db('integrations').where({ org_id: orgId, type: PIXEL, id }).delete();
  if (!n) throw notFound('Pixel not found');
  await audit({ orgId, actorId: actor.id, action: 'integration.meta_pixel_removed', targetType: 'integration', targetId: id });
}

// ------------------------------------------------------------------ Meta Conversions API
function userData(c, fbClick) {
  const u = {};
  const em = c.email ? String(c.email).trim().toLowerCase() : '';
  const ph = intlPhone(c.phone);
  const [fn, ...ln] = String(c.name || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (em) u.em = [sha(em)];
  if (ph) u.ph = [sha(ph)];
  if (fn && (em || ph)) { u.fn = [sha(fn)]; if (ln.length) u.ln = [sha(ln.join(' '))]; }
  if (ph.startsWith('94')) u.country = [sha('lk')];
  if (fbClick) u.fbc = `fb.1.${Date.parse(fbClick.at)}.${fbClick.fbclid}`;
  u.external_id = [sha(c.id)];
  return u;
}
function purchaseEvent(c, fbClick, currency, eventTime) {
  const value = Number(c.deal_value) || 0;
  return { event_name: 'Purchase', event_time: eventTime, action_source: 'system_generated', event_id: `won_${c.id}`,
    user_data: userData(c, fbClick), custom_data: { currency, value, content_name: 'Won sale' } };
}

/** A test Purchase that shows in Events Manager → Test events (with the test code Meta shows there). */
export async function testPixel(orgId, id, testCode) {
  const r = await db('integrations').where({ org_id: orgId, type: PIXEL, id }).first();
  if (!r) throw notFound('Pixel not found');
  if (!/^TEST\w{2,20}$/i.test(String(testCode || '').trim())) throw badRequest('Paste the test code from Events Manager → Test events (it starts with TEST).');
  const c = fromJson(r.config, {});
  const fake = { id: `test-${randomString(8)}`, email: 'test@example.com', phone: '0770000000', name: 'Test Customer', deal_value: 1000 };
  try { await graph(decryptSecret(c.token_enc), 'POST', `/${c.pixel_id}/events`, { data: [purchaseEvent(fake, null, 'LKR', Math.floor(Date.now() / 1000))], test_event_code: String(testCode).trim() }); } catch (e) { throw badRequest(`Meta said: ${e.message}`); }
  return { ok: true };
}

let running = false;
/** Send every Won sale of the last 7 days that has not reached Meta yet. */
export async function sendPending() {
  if (running) return 0; running = true;
  let sent = 0;
  try {
    const orgIds = (await db('integrations').where({ type: PIXEL, is_active: true }).distinct('org_id')).map((r) => r.org_id);
    for (const orgId of orgIds) {
      const sites = {};
      const pixels = (await db('integrations').where({ org_id: orgId, type: PIXEL })).map((r) => ({ ...publicPixel(r, sites), cfg: fromJson(r.config, {}) }));
      const currency = fromJson((await googleRow(orgId))?.config, {}).currency || 'LKR';
      const todo = await db('contacts').where({ org_id: orgId, stage: 'won' }).whereNull('meta_sent_at').where('won_at', '>=', new Date(Date.now() - 7 * DAY + 3600000).toISOString())
        .where((q) => q.whereNull('meta_tries').orWhere('meta_tries', '<', 5)).orderBy('won_at').limit(200);
      const clicks = await clicksOf(orgId, todo.map((c) => c.id));
      const visitSite = await visitorSites(todo.map((c) => c.id));
      for (const c of todo) {
        const fb = clickFor(clicks[c.id], 'fbclid', c.won_at);
        const site = fb?.website_id || clickFor(clicks[c.id], 'gclid', c.won_at)?.website_id || c.website_id || visitSite[c.id];
        const px = pixelFor(pixels, site);
        if (!px) continue; // no Pixel for this website yet: sent once one is added (within 7 days)
        if (!c.email && !intlPhone(c.phone) && !fb) { await db('contacts').where({ id: c.id }).update({ meta_error: 'No email, phone or Facebook click to match this customer.', meta_tries: 5 }); continue; }
        try {
          await graph(decryptSecret(px.cfg.token_enc), 'POST', `/${px.cfg.pixel_id}/events`, { data: [purchaseEvent(c, fb, currency, Math.floor(Date.parse(c.won_at) / 1000))] });
          await db('contacts').where({ id: c.id }).update({ meta_sent_at: now(), meta_error: null, meta_tries: (c.meta_tries || 0) + 1 });
          await db('integrations').where({ id: px.id }).update({ config: toJson({ ...px.cfg, sent: (px.cfg.sent || 0) + 1, last_sent_at: now(), last_error: null }) });
          px.cfg = { ...px.cfg, sent: (px.cfg.sent || 0) + 1 }; sent++;
        } catch (e) {
          const msg = String(e.message).slice(0, 290);
          await db('contacts').where({ id: c.id }).update({ meta_error: msg, meta_tries: e.code === 190 ? (c.meta_tries || 0) : (c.meta_tries || 0) + 1 });
          await db('integrations').where({ id: px.id }).update({ config: toJson({ ...px.cfg, last_error: msg }) });
          if (e.code === 190) break; // the token stopped working: try again after it is replaced
        }
      }
    }
  } finally { running = false; }
  return sent;
}

/**
 * A website visitor shared their phone or email (they became a lead): a Lead event to the website's Pixel, with the same
 * event id the chat widget gives the browser Pixel ("lead_<visitor id>"), so Meta counts it once even when both arrive.
 * This one also gets through when an ad blocker or the iPhone's tracking protection stops the browser Pixel.
 */
export async function sendLead({ visitor: v, contactId }) {
  const pixels = (await db('integrations').where({ org_id: v.org_id, type: PIXEL })).map((r) => ({ ...publicPixel(r, {}), cfg: fromJson(r.config, {}) }));
  const px = pixelFor(pixels, v.website_id);
  if (!px) return false;
  const c = await db('contacts').where({ id: contactId, org_id: v.org_id }).first();
  if (!c) return false;
  const fbclid = param(v.landing_url, 'fbclid');
  const user = userData(c, null);
  if (v.fbc) user.fbc = v.fbc; else if (fbclid) user.fbc = `fb.1.${Date.parse(v.created_at) || Date.now()}.${fbclid}`;
  if (v.fbp) user.fbp = v.fbp;
  if (v.ip) user.client_ip_address = v.ip;
  if (v.user_agent) user.client_user_agent = v.user_agent;
  const ev = { event_name: 'Lead', event_time: Math.floor(Date.now() / 1000), action_source: 'website', event_id: `lead_${v.id}`, event_source_url: v.current_url || v.landing_url || undefined,
    user_data: user, custom_data: { content_name: 'Live chat' } };
  try {
    await graph(decryptSecret(px.cfg.token_enc), 'POST', `/${px.cfg.pixel_id}/events`, { data: [ev] });
    return true;
  } catch (e) {
    await db('integrations').where({ id: px.id }).update({ config: toJson({ ...px.cfg, last_error: `Lead: ${String(e.message).slice(0, 280)}` }) });
    return false;
  }
}

let timer = null; let soon = null;
let leadWired = false;
/** Lead events (Conversions API): wired once with the app, also in tests. */
export function initLeadEvents() { if (leadWired) return; leadWired = true; bus.on('visitor.lead', (e) => { sendLead(e).catch((err) => console.error('[ads] lead', err.message)); }); }

/** Send soon (a sale was just marked Won, or a Pixel was added). */
export function kick() { if (config.isTest) return; clearTimeout(soon); soon = setTimeout(() => sendPending().catch((e) => console.error('[ads] send failed', e.message)), 3000); }
export function startAdConversions() {
  if (config.isTest || timer) return;
  timer = setInterval(() => sendPending().catch((e) => console.error('[ads] send failed', e.message)), 10 * 60000); timer.unref();
  bus.on('contact.stage', ({ contact }) => { if (contact?.stage === 'won') kick(); });
  kick();
}
