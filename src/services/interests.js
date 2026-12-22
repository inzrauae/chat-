import { db, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { bus } from '../lib/bus.js';

/**
 * What a customer is interested in, for picking campaign audiences:
 * - the pages they opened on the websites (visitor_pages, one row per visitor and page), and
 * - words in what they wrote to us (chats on the website, WhatsApp, email…) or in the pages' addresses and titles.
 */

/** host + path, lower case, without www, query, hash or a trailing slash: "possystem.lk/restaurant-pos". Null for non-web addresses. */
export function pageKey(url) {
  let u; try { u = new URL(String(url || '')); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (!host || host === 'localhost' || /^[\d.]+$/.test(host)) return null;
  let path = decodeURIComponent(u.pathname).toLowerCase().replace(/\/{2,}/g, '/').replace(/\/(index\.(html?|php))?$/, '');
  return `${host}${path}`.slice(0, 500);
}

export async function recordPage(visitor, url, title) {
  const page = pageKey(url); if (!page || !visitor?.id) return;
  const t = String(title || '').trim().slice(0, 300) || null; const at = now();
  const cur = await db('visitor_pages').where({ visitor_id: visitor.id, page }).first('id', 'title');
  if (cur) await db('visitor_pages').where({ id: cur.id }).update({ views: db.raw('views + 1'), last_at: at, ...(t && t !== cur.title ? { title: t } : {}) });
  else await db('visitor_pages').insert({ id: uuid(), org_id: visitor.org_id, website_id: visitor.website_id, visitor_id: visitor.id, page, title: t, views: 1, first_at: at, last_at: at })
    .onConflict(['visitor_id', 'page']).ignore();
}

/** contact id → the pages its website visits opened ([page, …]). */
export async function pagesOfContacts(orgId) {
  const rows = await db('visitor_pages as p').join('visitors as v', 'v.id', 'p.visitor_id').where('p.org_id', orgId).whereNotNull('v.contact_id').distinct('v.contact_id', 'p.page');
  const out = new Map();
  for (const r of rows) { if (!out.has(r.contact_id)) out.set(r.contact_id, []); out.get(r.contact_id).push(r.page); }
  return out;
}

/** The page's newest title, per page ("Restaurant POS System | POS System Sri Lanka"). */
export async function pageTitles(orgId, pages) {
  if (!pages.length) return {};
  const rows = await db('visitor_pages').where('org_id', orgId).whereIn('page', pages.slice(0, 500)).whereNotNull('title').orderBy('last_at', 'desc').select('page', 'title');
  const out = {}; for (const r of rows) if (!(r.page in out)) out[r.page] = r.title;
  return out;
}

/** Contacts who used one of the words: in their own messages (any channel) or in a page they opened (address or title). */
export async function contactsUsingWords(orgId, words) {
  const ws = [...new Set(words.map((w) => String(w).replace(/[%_]/g, '').trim().toLowerCase()).filter((w) => w.length >= 2))].slice(0, 20);
  if (!ws.length) return null;
  const like = (q, cols) => q.where((x) => { for (const w of ws) for (const c of cols) x.orWhereRaw(`lower(${c}) like ?`, [`%${w.replace(/[%_]/g, '')}%`]); });
  const fromChats = await like(db('messages as m').join('conversations as c', 'c.id', 'm.conversation_id').leftJoin('visitors as v', 'v.id', 'c.visitor_id')
    .where('c.org_id', orgId).where('m.sender_type', 'visitor'), ['m.body']).distinct(db.raw('coalesce(c.contact_id, v.contact_id) as contact_id'));
  const fromPages = await like(db('visitor_pages as p').join('visitors as v', 'v.id', 'p.visitor_id').where('p.org_id', orgId).whereNotNull('v.contact_id'), ['p.page', 'p.title'])
    .distinct('v.contact_id');
  return new Set([...fromChats, ...fromPages].map((r) => r.contact_id).filter(Boolean));
}

export function initInterests() {
  bus.on('visitor.page', ({ visitor, url }) => { recordPage(visitor, url || visitor?.current_url, visitor?.current_title).catch((e) => console.error('[pages]', e.message)); });
}
