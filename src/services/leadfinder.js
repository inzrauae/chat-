import os from 'node:os';
import { verificationsOf, LABEL as VERIFY_LABEL } from '../lib/emailverify.js';
import dns from 'node:dns';
import httpMod from 'node:http';
import httpsMod from 'node:https';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { AppError, badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { config } from '../config.js';
import { encryptSecret, decryptSecret, privateIp } from './email.js';
import { searchOverture, syncOverture, syncState as overtureState, isSyncing as overtureSyncing } from './overture.js';
import { step as rainbowStep } from './rainbowpages.js';

/**
 * Lead finder: finds Sri Lankan businesses to offer IT solutions to.
 *
 * Sources, all allowed for automated use:
 *  - OpenStreetMap (Overpass API, free): businesses of a category in a district, with the website, phone and the
 *    email the business added to the map.
 *  - Overture Maps (free open data, see overture.js): a local copy of ~140,000 Sri Lankan businesses, many with an
 *    email, website, phone and Facebook page; searched by type, district and your own words.
 *  - Rainbow Pages (rainbowpages.lk, Sri Lanka Telecom's directory, public listings API, see rainbowpages.js): ~63,000
 *    businesses, many with the email, website and phone they registered there; read by category, 100 at a time.
 *  - "All free sources": Overture Maps, Rainbow Pages and OpenStreetMap together, the same business found twice kept once.
 *  - Google Places API (New), with the workspace's own API key: the official way to search Google business profiles.
 * Each business's own website is then read (home page + its contact/about pages, robots.txt respected) for the
 * contact email the business publishes there. Only business contact details published by the business are kept,
 * each with the page it was found on.
 *
 * The work runs in the background, a little at a time, only while the server is not busy.
 */
const GOOGLE = 'google_places';
const UA = 'ApplanticsLeadFinder/1.0 (+https://chat.applantics.com/lead-finder-bot)';
export const OVERPASS = () => process.env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter';
export const PLACES = () => process.env.PLACES_URL || 'https://places.googleapis.com/v1/places:searchText';
export const http = { fetch: (...a) => fetch(...a), get: (url) => safeGet(url), lookup: (host) => (config.isTest ? Promise.reject(new Error('offline in tests')) : dns.promises.lookup(host)) }; // replaced in tests

const SHOPS = (v) => [['shop', v]];
export const CATEGORIES = {
  restaurants: { label: 'Restaurants & cafés', google: 'restaurant', osm: [['amenity', 'restaurant|cafe|fast_food|food_court']] },
  hotels: { label: 'Hotels & guest houses', google: 'hotel', osm: [['tourism', 'hotel|guest_house|hostel|motel|apartment']] },
  supermarkets: { label: 'Supermarkets & grocery shops', google: 'supermarket', osm: SHOPS('supermarket|convenience|grocery|wholesale') },
  pharmacies: { label: 'Pharmacies', google: 'pharmacy', osm: [['amenity', 'pharmacy'], ['shop', 'chemist']] },
  hardware: { label: 'Hardware stores', google: 'hardware store', osm: SHOPS('hardware|doityourself|trade|paint|building_materials') },
  clothing: { label: 'Clothing, textiles & shoes', google: 'clothing store', osm: SHOPS('clothes|fabric|tailor|shoes|boutique') },
  electronics: { label: 'Electronics, mobile & computer shops', google: 'mobile phone shop', osm: SHOPS('electronics|mobile_phone|computer|appliance') },
  bakeries: { label: 'Bakeries & sweet shops', google: 'bakery', osm: SHOPS('bakery|pastry|confectionery') },
  bookshops: { label: 'Bookshops & stationery', google: 'bookshop', osm: SHOPS('books|stationery|copyshop') },
  furniture: { label: 'Furniture shops', google: 'furniture store', osm: SHOPS('furniture|interior_decoration|kitchen') },
  jewellery: { label: 'Jewellers', google: 'jewellery shop', osm: SHOPS('jewelry') },
  vehicles: { label: 'Vehicle sales, garages & spare parts', google: 'vehicle spare parts', osm: SHOPS('car|car_repair|car_parts|motorcycle|tyres') },
  salons: { label: 'Salons & beauty', google: 'beauty salon', osm: SHOPS('hairdresser|beauty|cosmetics') },
  clinics: { label: 'Hospitals, clinics & labs', google: 'medical centre', osm: [['amenity', 'hospital|clinic|doctors|dentist'], ['healthcare', 'laboratory|clinic|centre']] },
  schools: { label: 'Schools, institutes & tuition', google: 'educational institute', osm: [['amenity', 'school|college|language_school|training|driving_school|university']] },
  gyms: { label: 'Gyms & fitness', google: 'gym', osm: [['leisure', 'fitness_centre|sports_centre']] },
  travel: { label: 'Travel agents & tours', google: 'travel agency', osm: [['shop', 'travel_agency'], ['office', 'travel_agent']] },
  offices: { label: 'Companies & offices', google: 'company', osm: [['office', 'company|it|accountant|lawyer|estate_agent|insurance|financial|logistics|consulting']] },
  industry: { label: 'Factories & manufacturers', google: 'manufacturer', osm: [['craft', '.'], ['man_made', 'works']] },
  custom: { label: 'Your own words (Overture / Rainbow Pages / Google)', google: '', osm: [] },
};
export const AREAS = {
  LK: 'All Sri Lanka', 'LK-11': 'Colombo', 'LK-12': 'Gampaha', 'LK-13': 'Kalutara', 'LK-21': 'Kandy', 'LK-22': 'Matale', 'LK-23': 'Nuwara Eliya',
  'LK-31': 'Galle', 'LK-32': 'Matara', 'LK-33': 'Hambantota', 'LK-41': 'Jaffna', 'LK-42': 'Kilinochchi', 'LK-43': 'Mannar', 'LK-44': 'Vavuniya',
  'LK-45': 'Mullaitivu', 'LK-51': 'Batticaloa', 'LK-52': 'Ampara', 'LK-53': 'Trincomalee', 'LK-61': 'Kurunegala', 'LK-62': 'Puttalam',
  'LK-71': 'Anuradhapura', 'LK-72': 'Polonnaruwa', 'LK-81': 'Badulla', 'LK-82': 'Monaragala', 'LK-91': 'Ratnapura', 'LK-92': 'Kegalle',
};
const MAX_PER_SEARCH = 1000;
export const SOURCES = { all: 'All free sources', overture: 'Overture Maps', rainbow: 'Rainbow Pages', osm: 'OpenStreetMap', google: 'Google' };

// ------------------------------------------------------------------ helpers
const clip = (s, n) => (s === undefined || s === null || s === '' ? null : String(s).trim().slice(0, n) || null);
export function normWebsite(w) {
  let s = String(w || '').trim(); if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try { const u = new URL(s); if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) return null; return u.href.slice(0, 500); } catch { return null; }
}
export const hostOf = (w) => { try { return new URL(w).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };
// Social and directory pages are not the business's own website: nothing there to read.
const NOT_OWN_SITE = /(^|\.)(facebook|fb|instagram|twitter|x|linkedin|youtube|tiktok|wa|whatsapp|google|goo|bit|linktr|yellow\.lk|lankayp|tripadvisor|booking|agoda)\.(com|me|gl|ly|ee|lk|co)$/i;

const BAD_EMAIL = /\.(png|jpe?g|gif|webp|svg|css|js)$|example\.|@(sentry|wixpress|.*sentry\.io)|yourdomain|domain\.com|email\.com|yourname|name@|user@|test@|noreply|no-reply|donotreply|@2x|u00/i;
export function extractEmails(html) {
  const found = new Set();
  const add = (e) => { const m = String(e || '').trim().toLowerCase().replace(/^mailto:/, '').split('?')[0]; if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(m) && m.length <= 120 && !BAD_EMAIL.test(m)) found.add(m); };
  for (const m of html.matchAll(/data-cfemail="([0-9a-f]+)"/gi)) { // Cloudflare email protection
    const h = m[1]; const k = parseInt(h.slice(0, 2), 16); let s = '';
    for (let i = 2; i < h.length; i += 2) s += String.fromCharCode(parseInt(h.slice(i, i + 2), 16) ^ k);
    add(s);
  }
  for (const m of html.matchAll(/mailto:([^"'>\s]+)/gi)) add(decodeURIComponent(m[1].replace(/&#64;|%40/g, '@')));
  const text = html.replace(/&#64;|&#x40;|\s*\[at\]\s*|\s*\(at\)\s*/gi, '@').replace(/<[^>]+>/g, ' ');
  for (const m of text.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi)) add(m[0]);
  return [...found];
}

/** Contact / about pages of the same site, from the links on its home page. */
export function contactLinks(html, base) {
  const out = []; const host = hostOf(base);
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    if (!/contact|about|reach|location|support|get-in-touch|සම්බන්ධ|தொடர்பு/i.test(`${m[1]} ${m[2].replace(/<[^>]+>/g, '')}`)) continue;
    try { const u = new URL(m[1], base); if (/^https?:$/.test(u.protocol) && hostOf(u.href) === host && !out.includes(u.href)) out.push(u.href); } catch { /* bad link */ }
    if (out.length >= 3) break;
  }
  return out;
}

export function robotsAllows(txt, path) {
  let applies = false; let anyGroup = false; const disallow = []; const allow = [];
  for (const raw of String(txt || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim(); const i = line.indexOf(':'); if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(); const v = line.slice(i + 1).trim();
    if (k === 'user-agent') { if (anyGroup) { applies = false; anyGroup = false; } if (v === '*' || /applanticsleadfinder/i.test(v)) applies = true; }
    else if (k === 'disallow' || k === 'allow') { anyGroup = true; if (applies && v) (k === 'allow' ? allow : disallow).push(v); }
  }
  const hit = (rules) => Math.max(-1, ...rules.filter((r) => path.startsWith(r.replace(/\*.*$/, ''))).map((r) => r.length));
  return hit(allow) >= hit(disallow);
}

/** GET a public web page: only http(s) on standard ports, never a private / local address (checked at connect time), ≤ 800 KB. */
function safeGet(url, hops = 0) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch { return reject(new Error('bad url')); }
    if (!/^https?:$/.test(u.protocol) || (u.port && !['80', '443'].includes(u.port))) return reject(new Error('not a web page'));
    const lookup = (host, opts, cb) => dns.lookup(host, { all: true }, (err, addrs) => {
      if (err) return cb(err);
      const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: 4 }];
      if (!list.length || (config.isProd && list.some((a) => privateIp(a.address)))) return cb(new Error('address not allowed'));
      return opts?.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
    });
    const mod = u.protocol === 'https:' ? httpsMod : httpMod;
    const req = mod.get(u, { lookup, headers: { 'user-agent': UA, accept: 'text/html,text/plain;q=0.9,*/*;q=0.5', 'accept-encoding': 'identity' }, timeout: 12000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 3) {
        res.resume(); return safeGet(new URL(res.headers.location, u).href, hops + 1).then(resolve, reject);
      }
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > 800000) { req.destroy(); resolve({ status: res.statusCode, url: u.href, text: Buffer.concat(chunks).toString('utf8') }); } else chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, url: u.href, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// ------------------------------------------------------------------ Google Places key
const keyRow = (orgId) => db('integrations').where({ org_id: orgId, type: GOOGLE }).first();
async function googleKey(orgId) { const r = await keyRow(orgId); return r ? decryptSecret(fromJson(r.config, {}).key_enc) : null; }
// Stay inside Google's free monthly allowance (1,000 Text Search Enterprise requests): every request is counted per
// Google billing month (Pacific time) and Google searches stop at the limit; they carry on by themselves next month.
export const FREE_LIMIT = () => Number(process.env.PLACES_MONTHLY_LIMIT || 950);
const googleMonth = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
export async function googleUsage(orgId) { const u = fromJson((await keyRow(orgId))?.config, {}).usage; return u?.month === googleMonth() ? Number(u.count) : 0; }
async function countGoogle(orgId) {
  const r = await keyRow(orgId); if (!r) return;
  const c = fromJson(r.config, {}); const month = googleMonth();
  c.usage = { month, count: (c.usage?.month === month ? Number(c.usage.count) : 0) + 1 };
  await db('integrations').where({ id: r.id }).update({ config: toJson(c) });
}
const LIMIT_WORDS = () => `This month's ${FREE_LIMIT()} free Google requests are used, so Google is not charged. Google searches carry on by themselves on the 1st of next month; OpenStreetMap searches keep working.`;
export async function setGoogleKey(orgId, key, actor) {
  const k = String(key || '').trim();
  const row = await keyRow(orgId);
  if (!k) { if (row) await db('integrations').where({ id: row.id }).update({ config: toJson({ usage: fromJson(row.config, {}).usage }), is_active: false, updated_at: now() }); return { google: false }; }
  if (await googleUsage(orgId) >= FREE_LIMIT()) throw badRequest(LIMIT_WORDS());
  await placesSearch(k, 'pharmacy in Colombo, Sri Lanka', null, 1); // checks the key
  const cfg = { key_enc: encryptSecret(k), connected_at: now(), usage: fromJson(row?.config, {}).usage };
  if (row) await db('integrations').where({ id: row.id }).update({ config: toJson(cfg), is_active: true, updated_at: now() });
  else await db('integrations').insert({ id: uuid(), org_id: orgId, type: GOOGLE, config: toJson(cfg), is_active: true, created_at: now(), updated_at: now() });
  await countGoogle(orgId);
  await audit({ orgId, actorId: actor?.id, action: 'leadfinder.google_key', targetType: 'integration' });
  return { google: true };
}

async function placesSearch(key, textQuery, pageToken, pageSize = 20) {
  let res;
  try {
    res = await http.fetch(PLACES(), { method: 'POST', signal: AbortSignal.timeout(30000), headers: { 'content-type': 'application/json', 'X-Goog-Api-Key': key,
      'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.websiteUri,places.nationalPhoneNumber,places.internationalPhoneNumber,places.primaryTypeDisplayName,places.businessStatus,nextPageToken' },
    body: JSON.stringify({ textQuery, regionCode: 'LK', languageCode: 'en', pageSize, ...(pageToken ? { pageToken } : {}) }) });
  } catch (e) { throw new AppError(502, 'places_unreachable', `Could not reach Google: ${e.message}`); }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw badRequest(`Google Places: ${j.error?.message || `error ${res.status}`}${res.status === 403 ? ' (turn on "Places API (New)" for this key in Google Cloud and check billing)' : ''}`);
  return j;
}

// ------------------------------------------------------------------ searches
export async function createSearch(orgId, { category, area, source, keyword }, actor, { autopilot_id = null } = {}) {
  if (!CATEGORIES[category]) throw badRequest('Choose a business type.');
  if (!AREAS[area]) throw badRequest('Choose a district.');
  if (!SOURCES[source]) throw badRequest('Choose where to search.');
  if (source === 'google' && !(await googleKey(orgId))) throw badRequest('Add your Google Places API key first, or search OpenStreetMap (free).');
  if (source === 'google' && await googleUsage(orgId) >= FREE_LIMIT()) throw badRequest(LIMIT_WORDS());
  if (category === 'custom' && (source === 'osm' || !String(keyword || '').trim())) throw badRequest('Write what to search for, e.g. "garment factory" (works with Overture Maps, Rainbow Pages, All free sources and Google).');
  if (['overture', 'all'].includes(source)) syncOverture().catch((e) => console.error('[lead finder] Overture', e.message)); // first time: copy the data in
  const dup = await db('lead_searches').where({ org_id: orgId, category, area, source, keyword: clip(keyword, 120) }).whereIn('status', ['running', 'paused']).first();
  if (dup) throw badRequest('This search is already running.');
  const s = { id: uuid(), org_id: orgId, category, keyword: clip(keyword, 120), area, source, status: 'running', state: toJson({ fetched: false }), found_count: 0, created_by: actor?.id || null, created_at: now(), updated_at: now(), ...(autopilot_id ? { autopilot_id } : {}) };
  await db('lead_searches').insert(s);
  kick();
  return s;
}
export async function setSearchState(orgId, id, action) {
  const s = await db('lead_searches').where({ org_id: orgId, id }).first(); if (!s) throw notFound('Search not found');
  if (action === 'delete') { await db('found_leads').where({ org_id: orgId, search_id: id, status: 'new' }).delete(); await db('lead_searches').where({ id }).delete(); return { ok: true }; }
  const status = action === 'pause' ? 'paused' : 'running';
  if (action === 'pause' && s.status !== 'running') throw badRequest('This search is not running.');
  await db('lead_searches').where({ id }).update({ status, last_error: null, updated_at: now() });
  if (status === 'running') kick();
  return { ...s, status };
}

const areaText = (a) => (a === 'LK' ? 'Sri Lanka' : `${AREAS[a]} District, Sri Lanka`);
function overpassQuery(s) {
  const area = s.area === 'LK' ? 'area["ISO3166-1"="LK"][admin_level=2]->.a;' : `area["ISO3166-2"="${s.area}"]->.a;`;
  const parts = CATEGORIES[s.category].osm.map(([k, v]) => `nwr(area.a)["${k}"~"^(${v})$"]["name"];`).join('');
  return `[out:json][timeout:120];${area}(${parts});out tags center ${MAX_PER_SEARCH};`;
}
export function fromOsm(el) {
  const t = el.tags || {};
  const email = t.email || t['contact:email'];
  const site = normWebsite(t.website || t['contact:website'] || t.url);
  return {
    source_ref: `${el.type}/${el.id}`, name: clip(t['name:en'] || t.name, 200), kind: clip(t.shop || t.amenity || t.tourism || t.office || t.craft || t.healthcare || t.leisure, 100),
    address: clip([t['addr:housenumber'], t['addr:street'], t['addr:city']].filter(Boolean).join(', '), 300), city: clip(t['addr:city'] || t['addr:district'], 100),
    phone: clip(t.phone || t['contact:phone'] || t.mobile || t['contact:mobile'], 50), website: site,
    emails: email ? String(email).split(/[;,\s]+/).filter(Boolean).map((e) => ({ email: e.toLowerCase(), found_on: `https://www.openstreetmap.org/${el.type}/${el.id}` })) : [],
  };
}
const fromPlace = (p) => ({
  source_ref: p.id, name: clip(p.displayName?.text, 200), kind: clip(p.primaryTypeDisplayName?.text, 100), address: clip(p.formattedAddress, 300),
  city: clip(String(p.formattedAddress || '').split(',').slice(-2, -1)[0], 100), phone: clip(p.nationalPhoneNumber || p.internationalPhoneNumber, 50), website: normWebsite(p.websiteUri), emails: [],
});

/** Saves new businesses; one already found (same source id, or the same website from another search) is skipped. */
async function saveLeads(s, items) {
  let added = 0;
  for (const it of items) {
    if (!it.name) continue;
    const source = it.source || s.source; it.website = normWebsite(it.website);
    const host = it.website ? hostOf(it.website) : null;
    if (await db('found_leads').where({ org_id: s.org_id, source, source_ref: it.source_ref }).first('id')) continue;
    if (host && !NOT_OWN_SITE.test(host) && await db('found_leads').where({ org_id: s.org_id, host }).first('id')) continue;
    if (await db('found_leads').where({ org_id: s.org_id, search_id: s.id }).whereRaw('lower(name) = ?', [it.name.toLowerCase()]).first('id')) continue; // same business from another source
    const emails = it.emails.filter((e) => /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e.email)).slice(0, 5);
    const ownSite = it.website && host && !NOT_OWN_SITE.test(host);
    const guess = !ownSite && !emails.length && guessHosts(it.name).length; // no website, no email: try the business's own name as a website
    await db('found_leads').insert({ id: uuid(), org_id: s.org_id, search_id: s.id, source, source_ref: it.source_ref, name: it.name, category: s.category, kind: it.kind,
      address: it.address, city: it.city, phone: it.phone, website: ownSite ? it.website : null, host: ownSite ? host : null, emails: toJson(emails),
      socials: toJson([...(it.socials || []), ...(it.website && !ownSite ? [it.website] : [])].slice(0, 5)), status: 'new', crawled_at: ownSite || guess ? null : now(), created_at: now() });
    added++;
  }
  return added;
}

/** One step of a search: fetch businesses (one Overpass query, or one page of 20 from Google). */
async function fetchStep(s) {
  const st = fromJson(s.state, {});
  if (s.source === 'overture' || s.source === 'all') return fetchFree(s, st);
  if (s.source === 'rainbow') {
    const r = await rainbowStep(s, st.rainbow);
    const found = Number(s.found_count) + await saveLeads(s, r.items);
    return db('lead_searches').where({ id: s.id }).update({ state: toJson({ fetched: r.done || found >= MAX_PER_SEARCH, rainbow: r.state }), found_count: found, last_error: null, updated_at: now() });
  }
  let items = []; let next = null;
  if (s.source === 'osm') {
    let res;
    try { res = await http.fetch(OVERPASS(), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA }, body: `data=${encodeURIComponent(overpassQuery(s))}`, signal: AbortSignal.timeout(150000) }); }
    catch (e) { throw new Error(`OpenStreetMap did not answer (${e.message}). It is tried again later.`); }
    if (res.status === 429 || res.status === 504) throw new Error('OpenStreetMap is busy. It is tried again later.');
    if (!res.ok) throw new Error(`OpenStreetMap error ${res.status}`);
    items = ((await res.json()).elements || []).map(fromOsm);
  } else {
    const key = await googleKey(s.org_id); if (!key) throw new Error('The Google Places API key was removed.');
    if (await googleUsage(s.org_id) >= FREE_LIMIT()) return; // waits for next month
    await countGoogle(s.org_id); // counted before the call: a failed request is never left uncounted
    const what = s.category === 'custom' ? s.keyword : (s.keyword || CATEGORIES[s.category].google);
    const j = await placesSearch(key, `${what} in ${areaText(s.area)}`, st.next_page || null);
    items = (j.places || []).filter((p) => p.businessStatus !== 'CLOSED_PERMANENTLY').map(fromPlace);
    next = j.nextPageToken || null;
  }
  const added = await saveLeads(s, items);
  const found = Number(s.found_count) + added;
  await db('lead_searches').where({ id: s.id }).update({ state: toJson({ fetched: !next || found >= MAX_PER_SEARCH, next_page: next }), found_count: found, last_error: null, updated_at: now() });
}

async function fetchOsm(s) {
  let res;
  try { res = await http.fetch(OVERPASS(), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA }, body: `data=${encodeURIComponent(overpassQuery(s))}`, signal: AbortSignal.timeout(150000) }); }
  catch (e) { throw new Error(`OpenStreetMap did not answer (${e.message}). It is tried again later.`); }
  if (res.status === 429 || res.status === 504) throw new Error('OpenStreetMap is busy. It is tried again later.');
  if (!res.ok) throw new Error(`OpenStreetMap error ${res.status}`);
  return ((await res.json()).elements || []).map((el) => ({ ...fromOsm(el), source: 'osm' }));
}
/** Overture Maps, or all free sources: one source per step (Rainbow Pages over several); a source that keeps failing is skipped, the others still count. */
async function fetchFree(s, st) {
  const parts = s.source === 'overture' ? ['overture'] : ['overture', 'rainbow', ...(s.category === 'custom' ? [] : ['osm'])];
  const done = st.done || []; const part = parts.find((p) => !done.includes(p));
  const finish = async (extra = {}) => {
    const d = [...done, part]; const found = Number(s.found_count) + (extra.added || 0);
    await db('lead_searches').where({ id: s.id }).update({ state: toJson({ fetched: parts.every((p) => d.includes(p)), done: d, notes: { ...(st.notes || {}), ...(extra.note ? { [part]: extra.note } : {}) } }),
      found_count: found, last_error: extra.note && parts.length === 1 ? extra.note : null, updated_at: now() });
  };
  if (part === 'overture') {
    const o = await overtureState();
    if (!o?.count) {
      if (!overtureSyncing()) syncOverture().catch((e) => console.error('[lead finder] Overture', e.message));
      if (o?.last_error && !overtureSyncing()) throw new Error(`Overture Maps: ${o.last_error}`);
      await db('lead_searches').where({ id: s.id }).update({ last_error: 'Getting the Overture Maps businesses ready (first time only, a few minutes)…', updated_at: now() });
      return;
    }
    return finish({ added: await saveLeads(s, await searchOverture(s, MAX_PER_SEARCH)) });
  }
  if (part === 'rainbow') {
    let r;
    try { r = await rainbowStep(s, st.rainbow); } catch (e) {
      const fails = (st.rainbow_fails || 0) + 1;
      if (fails >= 3) return finish({ note: `Rainbow Pages skipped: ${e.message}` });
      return db('lead_searches').where({ id: s.id }).update({ state: toJson({ ...st, rainbow_fails: fails }), last_error: clip(e.message, 500), updated_at: now() });
    }
    const added = await saveLeads(s, r.items);
    if (r.done || Number(s.found_count) + added >= MAX_PER_SEARCH) return finish({ added });
    return db('lead_searches').where({ id: s.id }).update({ state: toJson({ ...st, rainbow: r.state }), found_count: Number(s.found_count) + added, last_error: null, updated_at: now() });
  }
  try { return await finish({ added: await saveLeads(s, await fetchOsm(s)) }); } catch (e) {
    const fails = (st.osm_fails || 0) + 1;
    if (fails >= 3) return finish({ note: `OpenStreetMap skipped: ${e.message}` });
    await db('lead_searches').where({ id: s.id }).update({ state: toJson({ ...st, osm_fails: fails }), last_error: clip(e.message, 500), updated_at: now() });
  }
}

/** Website names to try for a business with no website listed: its name as one word, .lk and .com. */
export function guessHosts(name) {
  const slug = String(name || '').toLowerCase().normalize('NFD').replace(/\(.*?\)|pvt|ltd|private|limited/g, '').replace(/[^a-z0-9]/g, '');
  return slug.length >= 6 && slug.length <= 40 ? [`${slug}.lk`, `${slug}.com`] : [];
}
const titleOf = (html) => (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '').toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');

/** Reads a business's website for the contact email it publishes: home page, then up to 3 contact/about pages. */
export async function crawlLead(lead) {
  let guessed = null;
  if (!lead.website) { // try the business's name as its website; kept only if that site's title carries the name
    for (const h of guessHosts(lead.name)) { try { await http.lookup(h); guessed = h; break; } catch { /* no such site */ } }
    if (!guessed) return db('found_leads').where({ id: lead.id }).update({ crawled_at: now(), crawl_error: 'No website' });
    lead = { ...lead, website: `http://${guessed}/` };
  }
  const base = lead.website; const emails = fromJson(lead.emails, []); const have = new Set(emails.map((e) => e.email));
  const done = (crawl_error = null) => db('found_leads').where({ id: lead.id }).update({ emails: toJson(emails.slice(0, 5)), crawled_at: now(), crawl_error: clip(crawl_error, 300),
    ...(guessed && !crawl_error ? { website: base, host: guessed } : {}) });
  if (guessed) { // check before reading on
    let home; try { home = await http.get(base); } catch { home = null; }
    const slug = guessHosts(lead.name)[0].replace(/\.lk$/, '');
    if (!home || home.status >= 400 || !titleOf(home.text).includes(slug)) return db('found_leads').where({ id: lead.id }).update({ crawled_at: now(), crawl_error: 'No website' });
  }
  const origin = new URL(base).origin;
  let robots = '';
  try { const r = await http.get(`${origin}/robots.txt`); if (r.status === 200) robots = r.text; } catch { /* none */ }
  const take = (text, url) => { for (const e of extractEmails(text)) if (!have.has(e)) { have.add(e); emails.push({ email: e, found_on: url }); } };
  if (!robotsAllows(robots, new URL(base).pathname || '/')) return done('The website asks robots not to read it.');
  let home;
  try { home = await http.get(base); } catch (e) { return done(`Website not reachable (${e.message})`); }
  if (home.status >= 400) return done(`Website answered ${home.status}`);
  take(home.text, home.url);
  for (const link of contactLinks(home.text, home.url)) {
    if (emails.length >= 5) break;
    if (!robotsAllows(robots, new URL(link).pathname)) continue;
    try { const p = await http.get(link); if (p.status < 400) take(p.text, p.url); } catch { /* skip page */ }
  }
  // Emails at the website's own domain first: they are the business's own addresses.
  const host = hostOf(base);
  emails.sort((a, b) => Number(b.email.endsWith(`@${host}`)) - Number(a.email.endsWith(`@${host}`)));
  return done();
}

// ------------------------------------------------------------------ background work, only while the server is idle
const loopDelay = monitorEventLoopDelay({ resolution: 20 }); loopDelay.enable();
/** How much of the server is free right now: 0 = busy (background work waits) … 1 = idle. CPU load per core, event-loop delay, memory. */
export function serverRoom() {
  const load = os.loadavg()[0] / Math.max(1, os.cpus().length);
  const lag = loopDelay.mean / 1e6; loopDelay.reset();
  const mem = 1 - os.freemem() / os.totalmem();
  if (load > 0.6 || lag > 60 || mem > 0.92) return 0;
  return Math.max(0, Math.min(1 - load / 0.6, 1 - lag / 60, (0.92 - mem) / 0.5, 1));
}
export const serverBusy = () => serverRoom() === 0;
const CRAWL_MIN = 3; const CRAWL_MAX = 8; const CRAWL_PARALLEL = 4;
let working = false;
/** One small unit of work: a fetch step of one search, or reading a few websites. Returns what it did. */
export async function runLeadFinderTick({ force = false } = {}) {
  if (working) return 'busy-self';
  const room = force ? 1 : serverRoom(); if (!room) return 'server-busy';
  working = true;
  try {
    const s = await db('lead_searches').where({ status: 'running' }).orderBy('updated_at');
    const atLimit = {};
    for (const x of s) if (x.source === 'google' && atLimit[x.org_id] === undefined) atLimit[x.org_id] = await googleUsage(x.org_id) >= FREE_LIMIT();
    for (const x of s) if (x.source === 'google' && atLimit[x.org_id] && !fromJson(x.state, {}).fetched && x.last_error !== LIMIT_WORDS()) await db('lead_searches').where({ id: x.id }).update({ last_error: LIMIT_WORDS() });
    const toFetch = s.find((x) => !fromJson(x.state, {}).fetched && !(x.source === 'google' && atLimit[x.org_id]));
    if (toFetch) {
      try { await fetchStep(toFetch); } catch (e) {
        const fails = (fromJson(toFetch.state, {}).fails || 0) + 1;
        await db('lead_searches').where({ id: toFetch.id }).update({ last_error: clip(e.message, 500), state: toJson({ ...fromJson(toFetch.state, {}), fails }), updated_at: now(), ...(fails >= 5 || e.status === 400 ? { status: 'failed' } : {}) });
      }
      return 'fetched';
    }
    const ids = s.map((x) => x.id); if (!ids.length) return 'idle';
    // More websites at a time when the server is idle, fewer when it is working (balanced with chats and everything else).
    const batch = await db('found_leads').whereIn('search_id', ids).whereNull('crawled_at').orderBy('created_at').limit(force ? CRAWL_MIN : Math.round(CRAWL_MIN + (CRAWL_MAX - CRAWL_MIN) * room));
    for (let i = 0; i < batch.length; i += CRAWL_PARALLEL) {
      if (i && !force && serverBusy()) break;
      await Promise.all(batch.slice(i, i + CRAWL_PARALLEL).map((l) => crawlLead(l).catch((e) => db('found_leads').where({ id: l.id }).update({ crawled_at: now(), crawl_error: clip(e.message, 300) }))));
    }
    for (const x of s) {
      if (fromJson(x.state, {}).fetched && !(await db('found_leads').where({ search_id: x.id }).whereNull('crawled_at').first('id'))) await db('lead_searches').where({ id: x.id }).update({ status: 'done', updated_at: now() });
    }
    return batch.length ? 'crawled' : 'done';
  } finally { working = false; }
}
let timer = null;
function kick() { if (timer && !config.isTest) setTimeout(tickLoop, 2000).unref(); }
// While websites are waiting to be read and the server has room, the next batch follows after a few seconds instead of 30.
let soon = null;
function tickLoop() {
  runLeadFinderTick().then((r) => {
    if (r !== 'crawled' || soon || serverBusy()) return;
    soon = setTimeout(() => { soon = null; tickLoop(); }, 5000); soon.unref();
  }).catch((e) => console.error('[lead finder]', e.message));
}
export function startLeadFinder() {
  if (timer || config.isTest) return;
  timer = setInterval(tickLoop, 30000);
  timer.unref();
  // New Overture Maps release (monthly): checked twice a day, copied in while the server is not busy.
  const refresh = () => { if (!serverBusy()) syncOverture().catch((e) => console.error('[lead finder] Overture', e.message)); };
  setTimeout(refresh, 120000).unref(); setInterval(refresh, 12 * 3600000).unref();
}

// ------------------------------------------------------------------ dashboard
export async function overview(orgId) {
  const searches = await db('lead_searches').where({ org_id: orgId }).orderBy('created_at', 'desc');
  const counts = await db('found_leads').where({ org_id: orgId }).select('search_id').count({ n: '*' }).sum({ crawled: db.raw("case when crawled_at is null then 0 else 1 end") }).sum({ withEmail: db.raw("case when emails is not null and emails <> '[]' then 1 else 0 end") }).groupBy('search_id');
  const by = Object.fromEntries(counts.map((c) => [c.search_id, c]));
  const [tot] = await db('found_leads').where({ org_id: orgId }).count({ n: '*' }).sum({ withEmail: db.raw("case when emails is not null and emails <> '[]' then 1 else 0 end") }).sum({ added: db.raw("case when status = 'added' then 1 else 0 end") });
  return {
    google: !!(await googleKey(orgId)), google_usage: { used: await googleUsage(orgId), limit: FREE_LIMIT() }, busy: serverBusy(),
    overture: await overtureState().then((o) => ({ ready: !!o?.count, count: Number(o?.count || 0), release: o?.release || null, syncing: overtureSyncing(), error: o?.count ? null : o?.last_error || null })),
    sources: SOURCES,
    categories: Object.entries(CATEGORIES).map(([k, v]) => ({ key: k, label: v.label })), areas: Object.entries(AREAS).map(([k, v]) => ({ key: k, label: v })),
    totals: { leads: Number(tot?.n || 0), with_email: Number(tot?.withEmail || 0), added: Number(tot?.added || 0) },
    searches: searches.map((s) => ({ id: s.id, category: s.category, category_label: CATEGORIES[s.category]?.label || s.category, keyword: s.keyword, area: s.area, area_label: AREAS[s.area], source: s.source, status: s.status, autopilot_id: s.autopilot_id || null,
      found: Number(by[s.id]?.n || 0), read: Number(by[s.id]?.crawled || 0), with_email: Number(by[s.id]?.withEmail || 0), last_error: s.last_error, created_at: s.created_at, updated_at: s.updated_at })),
  };
}
export async function listLeads(orgId, { search_id, status, has_email, q } = {}) {
  const qb = db('found_leads').where({ org_id: orgId }).orderBy('created_at', 'desc').limit(1000);
  if (search_id) qb.where({ search_id });
  if (status) qb.where({ status });
  if (has_email) qb.whereNotNull('emails').where('emails', '<>', '[]');
  if (q) { const like = `%${String(q).toLowerCase()}%`; qb.where((w) => w.whereRaw('lower(name) like ?', [like]).orWhereRaw('lower(coalesce(emails, \'\')) like ?', [like]).orWhereRaw('lower(coalesce(city, \'\')) like ?', [like]).orWhereRaw('lower(coalesce(address, \'\')) like ?', [like])); }
  const rows = await qb;
  const ver = await verificationsOf(rows.flatMap((l) => fromJson(l.emails, []).map((e) => e.email)));
  const withVer = (e) => { const v = ver[String(e.email || '').toLowerCase()]; return v ? { ...e, verify: { status: v.status, label: VERIFY_LABEL[v.status], reason: v.reason } } : e; };
  return rows.map((l) => ({ ...l, emails: fromJson(l.emails, []).map(withVer), socials: fromJson(l.socials, []), category_label: CATEGORIES[l.category]?.label || l.category }));
}

const phoneOf = (p) => { let d = String(p || '').split(/[;,/]/)[0].replace(/\D/g, ''); if (!d) return null; if (d.startsWith('0')) d = `94${d.slice(1)}`; if (d.length === 9) d = `94${d}`; return d.length >= 10 && d.length <= 15 ? `+${d}` : null; };
/** Adds chosen leads to Contacts (stage New, tag "lead finder"), ready for email / SMS / WhatsApp campaigns. */
export async function addToContacts(orgId, ids, { website_id = null } = {}) {
  let added = 0; let linked = 0;
  const leads = await db('found_leads').where({ org_id: orgId }).whereIn('id', ids.slice(0, 1000));
  for (const l of leads) {
    if (l.status === 'added') continue;
    const email = fromJson(l.emails, [])[0]?.email || null; const phone = phoneOf(l.phone);
    if (!email && !phone) continue;
    let c = email ? await db('contacts').where({ org_id: orgId }).whereRaw('lower(email) = ?', [email]).first('id') : null;
    if (!c && phone) c = await db('contacts').where({ org_id: orgId, phone }).first('id');
    if (c) linked++;
    else {
      c = { id: uuid() };
      await db('contacts').insert({ id: c.id, org_id: orgId, website_id, name: l.name, email, phone, stage: 'new', source: 'lead_finder', source_detail: clip(l.website || l.city, 200),
        tags: toJson(['lead finder', CATEGORIES[l.category]?.label || l.category].filter(Boolean)),
        attributes: toJson({ company: l.name, website: l.website, address: l.address, city: l.city, business_type: l.kind, found_on: fromJson(l.emails, [])[0]?.found_on || null, ...(fromJson(l.socials, []).length ? { social: fromJson(l.socials, [])[0] } : {}) }),
        notes: `Found by Lead finder (${SOURCES[l.source] || l.source}).`, created_at: now() });
      added++;
    }
    await db('found_leads').where({ id: l.id }).update({ status: 'added', contact_id: c.id });
  }
  return { added, linked };
}
export async function setLeadStatus(orgId, ids, status) {
  await db('found_leads').where({ org_id: orgId }).whereIn('id', ids.slice(0, 1000)).whereNot({ status: 'added' }).update({ status });
  return { ok: true };
}
