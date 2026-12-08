import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';

export const uuid = () => crypto.randomUUID();
const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export function randomString(len = 32) {
  const bytes = crypto.randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHA[bytes[i] % ALPHA.length];
  return s;
}
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const md5 = (s) => crypto.createHash('md5').update(String(s)).digest('hex');
export const hmacHex = (secret, payload) => crypto.createHmac('sha256', secret).update(payload).digest('hex');
export function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
export const hashPassword = (p) => bcrypt.hash(p, 11);
export const checkPassword = (p, h) => (h ? bcrypt.compare(p, h) : Promise.resolve(false));
export function slugify(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_-]+/g, '-').slice(0, 50) || 'workspace';
}
