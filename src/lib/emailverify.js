import net from 'node:net';
import dns from 'node:dns';
import crypto from 'node:crypto';
import { db, now } from '../db/index.js';
import { config } from '../config.js';
import { privateIp } from '../services/email.js';

/**
 * Email verification, before a cold email is sent (Lead autopilot sends only to addresses this says are valid).
 *
 * Checks, in order:
 *  1. the address is well formed;
 *  2. it is not a placeholder or junk found on websites (you@example.com, name@domain.com, logo@2x.png, noreply@…);
 *  3. its domain is not a known typo (gmial.com) nor a throw-away mailbox service (mailinator.com…);
 *  4. its domain has a mail server (MX records);
 *  5. that mail server says the mailbox exists: we connect to it on port 25 and ask (EHLO, MAIL FROM, RCPT TO), then leave
 *     without sending anything (QUIT). A second RCPT to a made-up address at the same domain shows whether the server
 *     accepts every address ("catch-all"): then the mailbox cannot be confirmed.
 *
 * Results:
 *  - valid   — the mail server confirmed the mailbox;
 *  - invalid — the address cannot receive email (bad form, placeholder, typo, throw-away, no mail server, no such mailbox);
 *  - risky   — cannot be confirmed: the domain accepts every address, or the mailbox is full;
 *  - unknown — no answer yet (the server asked to try later, refused this server, or could not be reached); tried again later.
 *
 * Results are kept in the email_verifications table (valid / risky 30 days, invalid 90 days, unknown 6 hours) and shared by
 * every workspace: whether a mailbox exists does not depend on who asks.
 */
export const KEEP = { valid: 30, risky: 30, invalid: 90, unknown: 0.25 }; // days
export const MAX_TRIES = 3; // an address still "unknown" after this many checks stays unknown (not retried)
export const LABEL = { valid: 'Verified', invalid: 'Does not exist', risky: 'Cannot be confirmed', unknown: 'Not verified yet' };
const DAY = 86400000;

const SYNTAX = /^[a-z0-9._%+-]{1,64}@(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
const PLACEHOLDER = /\.(png|jpe?g|gif|webp|svg|css|js|ico|bmp|tiff?)$|@2x|@3x|@example\.(com|org|net)$|@(sentry|wixpress)\b|sentry(-next)?\.(io|wixpress\.com)$|yourdomain|yoursite|yourcompany|@domain\.(com|lk)$|@email\.(com|lk)$|@mail\.com$|@company\.com$|yourname|^(name|user|username|test|email|you|your|someone|somebody|firstname|first\.last|john\.?doe|jane\.?doe|abc|xyz|xxx|sample|demo)@|no-?reply|do-?not-?reply|^mailer-daemon@|^postmaster@/i;
const TYPO = { 'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gamil.com': 'gmail.com', 'gmal.com': 'gmail.com', 'gmaill.com': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.con': 'gmail.com', 'gmail.cm': 'gmail.com', 'gmail.om': 'gmail.com', 'gnail.com': 'gmail.com', 'gmail.lk': 'gmail.com',
  'hotmial.com': 'hotmail.com', 'hotmai.com': 'hotmail.com', 'hotmail.co': 'hotmail.com', 'hotmail.con': 'hotmail.com', 'hotmal.com': 'hotmail.com', 'yahooo.com': 'yahoo.com', 'yaho.com': 'yahoo.com', 'yahoo.co': 'yahoo.com', 'yahoo.con': 'yahoo.com', 'outlok.com': 'outlook.com', 'outlook.co': 'outlook.com', 'outlook.con': 'outlook.com', 'iclod.com': 'icloud.com' };
const DISPOSABLE = new Set(['mailinator.com', 'guerrillamail.com', 'guerrillamail.net', 'sharklasers.com', 'grr.la', '10minutemail.com', 'tempmail.com', 'temp-mail.org', 'tempmail.net', 'tempail.com', 'yopmail.com', 'trashmail.com',
  'getnada.com', 'nada.email', 'dispostable.com', 'maildrop.cc', 'throwawaymail.com', 'fakeinbox.com', 'mintemail.com', 'mohmal.com', 'emailondeck.com', 'burnermail.io', 'mailnesia.com', 'mailcatch.com', 'spamgourmet.com', 'moakt.com', 'tempr.email', 'discard.email', 'mytemp.email', 'emailfake.com', 'luxusmail.org', 'mail.tm']);

// ------------------------------------------------------------------ network (tests replace it: no network in tests)
/**
 * Tests: a domain with "nomx" has no mail server; one with "catchall" accepts every address; a mailbox named "nobox…" does
 * not exist; a domain with "greylist" answers "try later"; one with "noport" cannot be reached.
 */
export const verifyNet = {
  resolveMx: (d) => dns.promises.resolveMx(d),
  rcpt: (host, rcpts, opts) => smtpAsk(host, rcpts, opts),
  // Can this server reach a mail server that is always up? Asked before deciding that port 25 is blocked.
  reachable: async () => (await smtpAsk(process.env.EMAIL_VERIFY_PROBE_HOST || 'gmail-smtp-in.l.google.com', [], { helo: heloName(), from: fromAddr(), timeout: 10000 })).connected,
};
if (config.isTest) {
  verifyNet.reachable = async () => false; // tests: several unreachable servers in a row mean port 25 is blocked
  verifyNet.resolveMx = (d) => (/nomx/.test(d) ? Promise.reject(Object.assign(new Error('nope'), { code: 'ENOTFOUND' })) : Promise.resolve([{ exchange: `mx.${d}`, priority: 10 }]));
  verifyNet.rcpt = async (host, rcpts) => {
    if (/noport/.test(host)) return { connected: false, error: 'ECONNREFUSED' };
    return { connected: true, replies: rcpts.map((r) => (/greylist/.test(host) ? { code: 451, text: '451 4.7.1 Greylisted, try again later' }
      : /catchall/.test(host) || !/^(nobox|zz-check-)/.test(r) ? { code: 250, text: '250 2.1.5 OK' } : { code: 550, text: '550 5.1.1 No such user here' })) };
  };
}

/** Asks one mail server about some addresses: { connected, replies: [{ code, text }] } (one per address), or { connected, error }. */
async function smtpAsk(host, rcpts, opts) {
  // Only public addresses: a domain's MX record must not make this server talk to its own network.
  let address;
  try { address = (await dns.promises.lookup(host, { family: 4 })).address; } catch { return { connected: false, error: 'mail server not found', noHost: true }; }
  if (privateIp(address)) return { connected: false, error: 'private address', noHost: true };
  return smtpTalk(address, rcpts, opts);
}
function smtpTalk(host, rcpts, { helo, from, timeout = 12000 }) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port: 25 });
    let buf = ''; let greeted = false; let done = false; const lines = []; const replies = []; let waiter = null;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); try { sock.end('QUIT\r\n'); } catch { /* closed */ } setTimeout(() => sock.destroy(), 500).unref(); resolve(r); };
    const timer = setTimeout(() => finish({ connected: greeted, error: 'timeout' }), timeout);
    sock.setEncoding('utf8');
    sock.on('error', (e) => finish({ connected: greeted, error: e.code || e.message }));
    sock.on('close', () => finish({ connected: greeted, error: 'closed' }));
    sock.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); lines.push(line);
        if (/^\d{3}(?: |$)/.test(line)) { const r = { code: Number(line.slice(0, 3)), text: lines.join(' ').slice(0, 300) }; lines.length = 0; if (waiter) { const w = waiter; waiter = null; w(r); } else replies.push(r); }
      }
    });
    const reply = () => (replies.length ? Promise.resolve(replies.shift()) : new Promise((res) => { waiter = res; }));
    const say = async (cmd) => { sock.write(`${cmd}\r\n`); return reply(); };
    (async () => {
      const hi = await reply(); if (hi.code !== 220) return finish({ connected: false, error: `greeting ${hi.text}` });
      greeted = true;
      let e = await say(`EHLO ${helo}`); if (e.code !== 250) e = await say(`HELO ${helo}`);
      if (e.code !== 250) return finish({ connected: true, error: `HELO refused: ${e.text}` });
      const m = await say(`MAIL FROM:<${from}>`); if (m.code !== 250) return finish({ connected: true, error: `sender refused: ${m.text}` });
      const out = []; for (const r of rcpts) out.push(await say(`RCPT TO:<${r}>`));
      finish({ connected: true, replies: out });
    })().catch((err) => finish({ connected: greeted, error: err.message }));
  });
}

// ------------------------------------------------------------------ port 25 blocked?
// Many VPS providers block outgoing port 25. Several mail servers in a row that cannot be reached means it is this server,
// not them: checks wait 30 minutes (and say why) instead of marking addresses one by one.
const net25 = { fails: 0, blockedUntil: 0 };
export const port25Blocked = () => net25.blockedUntil > Date.now();
export const _resetVerify = () => { net25.fails = 0; net25.blockedUntil = 0; catchAll.clear(); };
const catchAll = new Map(); // domain -> time it was seen accepting every address

const heloName = () => process.env.EMAIL_VERIFY_HELO || (() => { try { return new URL(config.appUrl).hostname; } catch { return 'localhost'; } })();
// The sender named in MAIL FROM: some servers check that its domain receives mail, so the main domain (applantics.com), not the app's host name.
const fromAddr = () => process.env.EMAIL_VERIFY_FROM || `verify@${heloName().split('.').slice(-2).join('.')}`;

/** Checks an address now (no stored result used): { status, reason }. */
export async function checkEmail(input) {
  const email = String(input || '').trim().toLowerCase();
  if (!SYNTAX.test(email) || /\.\.|^\.|\.@/.test(email)) return { status: 'invalid', reason: 'Not a valid email address' };
  const [local, domain] = email.split('@');
  if (PLACEHOLDER.test(email)) return { status: 'invalid', reason: 'A placeholder or website code, not a real address' };
  if (TYPO[domain]) return { status: 'invalid', reason: `Mistyped domain (did they mean ${local}@${TYPO[domain]}?)` };
  if (DISPOSABLE.has(domain)) return { status: 'invalid', reason: 'A throw-away mailbox service' };

  let hosts;
  try {
    const mx = await Promise.race([verifyNet.resolveMx(domain), new Promise((_, no) => setTimeout(() => no(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), 6000).unref())]);
    hosts = (mx || []).filter((r) => r.exchange && r.exchange !== '.').sort((a, b) => a.priority - b.priority).map((r) => r.exchange);
  } catch (e) {
    if (['ENOTFOUND', 'ENODATA', 'NXDOMAIN'].includes(e.code)) return { status: 'invalid', reason: 'This domain has no mail server (it would bounce)' };
    return { status: 'unknown', reason: 'The domain did not answer (DNS); tried again later' };
  }
  if (!hosts.length) return { status: 'invalid', reason: 'This domain has no mail server (it would bounce)' };

  if (port25Blocked()) return { status: 'unknown', reason: 'This server cannot reach mail servers (outgoing port 25 is blocked)', blocked: true };
  const seen = catchAll.get(domain);
  if (seen && Date.now() - seen < DAY) return { status: 'risky', reason: 'The domain accepts every address, so this mailbox cannot be confirmed' };

  const probe = `zz-check-${crypto.randomBytes(5).toString('hex')}@${domain}`;
  let ans = null;
  for (const host of hosts.slice(0, 2)) {
    ans = await verifyNet.rcpt(host, [email, probe], { helo: heloName(), from: fromAddr() });
    if (ans.connected) break;
  }
  if (!ans.connected) {
    if (ans.noHost) return { status: 'invalid', reason: "The domain's mail server does not exist or is not on the internet (it would bounce)" };
    // Several unreachable in a row: blocked only if a mail server that is always up cannot be reached either (dead servers of small businesses are common).
    if (++net25.fails >= 4) { if (await verifyNet.reachable().catch(() => false)) net25.fails = 0; else net25.blockedUntil = Date.now() + 30 * 60000; }
    return { status: 'unknown', reason: port25Blocked() ? 'This server cannot reach mail servers (outgoing port 25 is blocked)' : "The domain's mail server did not answer; tried again later", blocked: port25Blocked() };
  }
  net25.fails = 0;
  if (!ans.replies) return { status: 'unknown', reason: `The mail server would not say (${String(ans.error || '').slice(0, 120)}); tried again later` };
  const [mine, fake] = ans.replies; const text = mine.text || '';
  if (mine.code === 250 || mine.code === 251) {
    if (fake && (fake.code === 250 || fake.code === 251)) { catchAll.set(domain, Date.now()); if (catchAll.size > 20000) catchAll.clear(); return { status: 'risky', reason: 'The domain accepts every address, so this mailbox cannot be confirmed' }; }
    return { status: 'valid', reason: 'The mail server confirmed this mailbox' };
  }
  if (mine.code === 552 || /mailbox (is )?full|quota|over ?quota/i.test(text)) return { status: 'risky', reason: 'The mailbox is full' };
  if (mine.code >= 500) {
    // Refused because of who is asking (this server's IP or name), not because the mailbox is missing: not a verdict.
    const aboutUs = /spam|block|black ?list|listed|reputation|rbl|spamhaus|barracuda|policy|reverse|ptr|helo|relay|not permitted|denied|rejected.*ip|client host/i.test(text);
    const aboutMailbox = /user|mailbox|recipient|address|account|exist|unknown|no such|invalid|not found|unavailable|disabled|5\.1\.[0-9]/i.test(text);
    if (aboutUs && !/5\.1\.[0-9]/.test(text)) return { status: 'unknown', reason: `The mail server refused to answer this server (${text.slice(0, 120)})` };
    if (aboutMailbox || mine.code === 550 || mine.code === 551 || mine.code === 553) return { status: 'invalid', reason: 'The mail server says this mailbox does not exist' };
  }
  return { status: 'unknown', reason: `The mail server asked to try later (${text.slice(0, 120)})` };
}

/** A stored result if still fresh, else null. */
export async function storedVerification(email) {
  const row = await db('email_verifications').where({ email: String(email || '').trim().toLowerCase() }).first();
  if (!row) return null;
  if (row.status === 'unknown' && row.tries >= MAX_TRIES) return row; // given up: stays unknown
  return Date.now() - Date.parse(row.checked_at) < KEEP[row.status] * DAY ? row : null;
}

/**
 * The address's verification: the stored one while fresh, else checked now and stored. { email, status, reason, tries, checked_at, fresh }.
 * While port 25 is blocked the address stays "unknown" without counting a try.
 */
export async function verifyEmail(input) {
  const email = String(input || '').trim().toLowerCase();
  const kept = await storedVerification(email);
  if (kept) return { ...kept, fresh: false };
  const prev = await db('email_verifications').where({ email }).first();
  const r = await checkEmail(email);
  const tries = r.status === 'unknown' ? (prev?.status === 'unknown' ? prev.tries : 0) + (r.blocked ? 0 : 1) : 0;
  const rec = { email, status: r.status, reason: String(r.reason || '').slice(0, 300), tries, checked_at: now() };
  if (email.length <= 254) {
    if (prev) await db('email_verifications').where({ email }).update(rec);
    else await db('email_verifications').insert(rec).catch(() => db('email_verifications').where({ email }).update(rec));
  }
  return { ...rec, fresh: true, blocked: !!r.blocked };
}

/** Was the address verified (valid) within this many days? Used just before sending, so a valid answer is not lost to a "try later" on a fresh check. */
export async function recentlyValid(email, days = 60) {
  const row = await db('email_verifications').where({ email: String(email || '').trim().toLowerCase(), status: 'valid' }).first('checked_at');
  return !!row && Date.now() - Date.parse(row.checked_at) < days * DAY;
}

/** Stored results of many addresses: { email: row } (any age). */
export async function verificationsOf(emails) {
  const list = [...new Set(emails.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))];
  if (!list.length) return {};
  const out = {};
  for (let i = 0; i < list.length; i += 500) for (const r of await db('email_verifications').whereIn('email', list.slice(i, i + 500))) out[r.email] = r;
  return out;
}
