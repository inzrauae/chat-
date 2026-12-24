import dns from 'node:dns';
import { config } from '../config.js';

/**
 * Can this address's domain receive email at all? (It has MX records.) Used before a cold email, so addresses on dead or
 * mistyped domains are not sent to and do not count as bounces. Answers are kept for a day. A DNS timeout counts as yes.
 */
const cache = new Map(); // domain -> { ok, at }
const DAY = 86400000;
// Tests: no network; a domain with "nomx" in it has no mail server.
export const mxDns = { resolveMx: (d) => (config.isTest ? (/nomx/.test(d) ? Promise.reject(Object.assign(new Error('nope'), { code: 'ENOTFOUND' })) : Promise.resolve([{ exchange: `mx.${d}`, priority: 10 }])) : dns.promises.resolveMx(d)) };
export async function domainReceivesMail(email) {
  const domain = String(email || '').toLowerCase().split('@')[1];
  if (!domain) return false;
  const hit = cache.get(domain); if (hit && Date.now() - hit.at < DAY) return hit.ok;
  let ok;
  try {
    const mx = await Promise.race([mxDns.resolveMx(domain), new Promise((_, no) => setTimeout(() => no(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), 5000))]);
    ok = Array.isArray(mx) && mx.some((r) => r.exchange && r.exchange !== '.');
  } catch (e) {
    ok = !['ENOTFOUND', 'ENODATA', 'NXDOMAIN'].includes(e.code); // no such domain / no MX: cannot receive; anything else (timeout…): give it the benefit of the doubt
  }
  if (cache.size > 20000) cache.clear();
  cache.set(domain, { ok, at: Date.now() });
  return ok;
}
export const _clearMx = () => cache.clear();
