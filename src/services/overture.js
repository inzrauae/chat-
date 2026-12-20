import { Worker } from 'node:worker_threads';
import { db, now } from '../db/index.js';
import { config } from '../config.js';

/**
 * Overture Maps (https://overturemaps.org): free, open map data from Meta, Microsoft, Amazon and others, published
 * monthly as Parquet files on a public S3 bucket (no key, no account). The Sri Lankan businesses are copied into
 * overture_places once per release, so Lead finder searches it instantly by type, district and keywords.
 */
export const OVERTURE = () => process.env.OVERTURE_URL || 'https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/';
export const http = { fetch: (...a) => fetch(...a) }; // replaced in tests
export const testHooks = { rows: null }; // tests: rows the "worker" returns
const ROW = 'lk';

export async function latestRelease() {
  const res = await http.fetch(`${OVERTURE()}?list-type=2&prefix=release/&delimiter=/`, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Overture Maps did not answer (${res.status})`);
  const rel = [...(await res.text()).matchAll(/<Prefix>release\/([^<]+?)\/<\/Prefix>/g)].map((m) => m[1]).sort();
  if (!rel.length) throw new Error('No Overture Maps release found');
  return rel[rel.length - 1];
}

function readRelease(release, onRows) {
  if (config.isTest) return Promise.resolve(onRows(testHooks.rows || []));
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./overture-worker.js', import.meta.url), { workerData: { base: OVERTURE(), release }, resourceLimits: { maxOldGenerationSizeMb: 1536 } });
    let chain = Promise.resolve();
    w.on('message', (m) => {
      if (m.rows) chain = chain.then(() => onRows(m.rows));
      else if (m.done) chain.then(resolve, reject);
      else if (m.error) reject(new Error(m.error));
    });
    w.on('error', reject);
    w.on('exit', (code) => { if (code) reject(new Error(`Overture reader stopped (${code})`)); });
  });
}

let syncing = null;
export const syncState = async () => (await db('overture_sync').where({ id: ROW }).first()) || null;
export const isSyncing = () => !!syncing;
/** Copies the newest release in if it is not here yet (or force). Safe to call often: one run at a time. */
export function syncOverture({ force = false } = {}) {
  if (!syncing) syncing = doSync(force).finally(() => { syncing = null; });
  return syncing;
}
async function doSync(force) {
  const st = await syncState();
  const save = (v) => (st ? db('overture_sync').where({ id: ROW }).update(v) : db('overture_sync').insert({ id: ROW, ...v }));
  try {
    const release = await latestRelease();
    if (!force && st?.release === release && Number(st.count) > 0) { await save({ checked_at: now(), last_error: null }); return 'current'; }
    let count = 0;
    // Upsert in small batches (no long lock on the database), then drop rows the new release no longer has.
    await readRelease(release, async (rows) => {
      for (let i = 0; i < rows.length; i += 400) {
        await db('overture_places').insert(rows.slice(i, i + 400)).onConflict('id').merge();
        count += Math.min(400, rows.length - i);
        await new Promise((r) => setTimeout(r, 10)); // let chat requests through between batches
      }
    });
    if (count < (config.isTest ? 1 : 1000)) throw new Error(`Only ${count} businesses read from Overture release ${release}; kept the previous copy.`);
    await db('overture_places').whereNot({ release }).delete();
    const v = { release, count, synced_at: now(), checked_at: now(), last_error: null };
    if (st) await db('overture_sync').where({ id: ROW }).update(v); else await db('overture_sync').insert({ id: ROW, ...v });
    console.log(`[lead finder] Overture Maps ${release}: ${count} Sri Lankan businesses`);
    return 'synced';
  } catch (e) {
    await save({ checked_at: now(), last_error: String(e.message).slice(0, 500) }).catch(() => {});
    throw e;
  }
}

/** Businesses of a type (or matching the words) in a district, those with an email / website first. */
export async function searchOverture({ category, area, keyword }, limit = 1000) {
  const q = db('overture_places');
  if (area && area !== 'LK') q.where({ district: area });
  if (category && category !== 'custom') q.where({ lf_category: category });
  const words = String(keyword || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2).slice(0, 6);
  if (words.length) {
    const score = words.map(() => "(case when lower(name) like ? or lower(replace(coalesce(categories, ''), '_', ' ')) like ? then 1 else 0 end)").join(' + ');
    const args = words.flatMap((w) => [`%${w}%`, `%${w}%`]);
    q.whereRaw(`(${score}) > 0`, args).orderByRaw(`(${score}) desc`, args);
  }
  q.orderByRaw("case when emails is not null and emails <> '[]' then 0 else 1 end").orderByRaw('case when website is null then 1 else 0 end').orderBy('confidence', 'desc').limit(limit);
  return (await q).map((p) => {
    const kind = (p.categories || '').split('>').pop().replace(/_/g, ' ') || null;
    const found = `https://explore.overturemaps.org/?mode=explore#17/${p.lat}/${p.lon}`;
    return { source: 'overture', source_ref: p.id, name: p.name, kind, address: p.address, city: p.city, phone: p.phone, website: p.website,
      emails: JSON.parse(p.emails || '[]').map((email) => ({ email, found_on: found })), socials: JSON.parse(p.socials || '[]') };
  });
}
