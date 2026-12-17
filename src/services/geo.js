import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import maxmind from 'maxmind';
import { db } from '../db/index.js';

/**
 * Visitor location (country, region, city) from their IP address, looked up in a database file kept on this server,
 * so IP addresses are never sent to another company. Data: "IP to City Lite" by DB-IP.com (CC BY 4.0), refreshed monthly.
 * Set GEO_DOWNLOAD=false to switch the download off (then place the .mmdb file at GEO_DB yourself).
 */
const file = () => path.resolve(process.env.GEO_DB || './data/geo/dbip-city-lite.mmdb');
let reader = null;
let loading = null;

async function open() {
  if (reader) return reader;
  if (!fs.existsSync(file())) return null;
  loading ||= maxmind.open(file()).then((r) => { reader = r; return r; }).finally(() => { loading = null; });
  return loading;
}

const PRIVATE = /^(10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|::1$|fc|fd|fe80:)/i;

/** { country: 'LK', region: 'Western Province', city: 'Colombo' } or null when unknown. */
export async function lookup(ip) {
  ip = String(ip || '').replace(/^::ffff:/, '');
  if (!ip || PRIVATE.test(ip) || !maxmind.validate(ip)) return null;
  const r = await open().catch(() => null);
  if (!r) return null;
  const g = r.get(ip);
  if (!g?.country?.iso_code) return null;
  return { country: g.country.iso_code, region: g.subdivisions?.[0]?.names?.en || null, city: g.city?.names?.en?.replace(/\s*\(.*\)\s*$/, '') || null }; // "Colombo (Colombo Division)" → "Colombo"
}

/** Download this month's database (or last month's, early in a month) when missing or older than 40 days. */
export async function ensureDatabase() {
  if (process.env.GEO_DOWNLOAD === 'false' || process.env.NODE_ENV === 'test') return false;
  const f = file();
  if (fs.existsSync(f) && Date.now() - fs.statSync(f).mtimeMs < 40 * 86400000) return false;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const d = new Date();
  const months = [0, 1].map((back) => { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1)); return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, '0')}`; });
  for (const m of months) {
    const res = await fetch(`https://download.db-ip.com/free/dbip-city-lite-${m}.mmdb.gz`).catch(() => null);
    if (!res?.ok) continue;
    const tmp = `${f}.download`;
    await pipeline(Readable.fromWeb(res.body), zlib.createGunzip(), fs.createWriteStream(tmp));
    await maxmind.open(tmp); // only replace the old file with one that opens
    fs.renameSync(tmp, f);
    reader = null;
    console.log(`[geo] location database updated (${m})`);
    return true;
  }
  console.error('[geo] could not download the location database; will try again later');
  return false;
}

/** Fill in location for visitors seen before the database was available (a batch at a time). */
export async function backfillVisitors(limit = 5000) {
  if (!(await open().catch(() => null))) return 0;
  const rows = await db('visitors').whereNull('country').whereNotNull('ip').where((q) => q.whereNull('source').orWhereNot('source', 'bot')).limit(limit).select('id', 'ip');
  let n = 0;
  for (const v of rows) {
    const g = await lookup(v.ip);
    await db('visitors').where({ id: v.id }).update(g ? { country: g.country, region: g.region, city: g.city } : { country: '--' }); // '--' = looked up, unknown
    if (g) n++;
  }
  return n;
}

/** Start-up: get the database if needed, fill in older visitors, then check again once a day. */
export function startGeo() {
  const run = () => ensureDatabase().catch((e) => console.error('[geo]', e.message)).then(() => backfillVisitors()).catch((e) => console.error('[geo backfill]', e.message));
  setTimeout(run, 5000).unref?.();
  setInterval(run, 86400000).unref?.();
}
