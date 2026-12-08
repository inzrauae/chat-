#!/usr/bin/env node
/**
 * Visitor load test for the chat widget (REST session + Socket.IO realtime).
 *
 *   node scripts/loadtest.js --url http://localhost:3000 --key wk_xxx --visitors 200 --messages 3 --rate 4 --hold 30
 *
 * Each simulated visitor: creates a session (REST), opens a /widget socket, sends N chat
 * messages (waiting for the server ack), sends page-view events, then stays connected for
 * --hold seconds. Reports connection success, ack latency percentiles and errors.
 *
 * Notes
 *  - The widget REST API is rate-limited per IP (300 req/min). From a single machine keep
 *    --rate (new visitors per second) at or below 4, or run the script from several hosts.
 *  - Each conversation consumes the target workspace's monthly conversation quota and the
 *    concurrent-visitor limit applies to live tracking. Use a workspace on a plan with
 *    enough headroom (e.g. an internal or enterprise workspace with custom limits).
 *  - Never point this at production without agreement — it creates real conversations.
 */
import { io } from 'socket.io-client';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]?.startsWith('--') || arr[i + 1] === undefined ? 'true' : arr[i + 1]]] : a), []));
const URL_ = (args.url || 'http://localhost:3000').replace(/\/$/, '');
const KEY = args.key;
const VISITORS = Number(args.visitors || 50);
const MESSAGES = Number(args.messages || 2);
const RATE = Number(args.rate || 4);
const HOLD = Number(args.hold || 10) * 1000;
if (!KEY) { console.error('Missing --key <widget key>. Find it in Dashboard → Websites → Install.'); process.exit(1); }

const stats = { sessions_ok: 0, sessions_failed: 0, sockets_ok: 0, sockets_failed: 0, messages_ok: 0, messages_failed: 0, ack_ms: [], connect_ms: [], errors: {} };
const err = (k) => { stats.errors[k] = (stats.errors[k] || 0) + 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]); };

async function visitor(i) {
  let token;
  try {
    const r = await fetch(`${URL_}/widget/v1/${KEY}/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: `${URL_}/loadtest/${i}`, title: `Load test ${i}` }) });
    if (!r.ok) { stats.sessions_failed++; err(`session_${r.status}`); return; }
    token = (await r.json()).visitor_token; stats.sessions_ok++;
  } catch (e) { stats.sessions_failed++; err(`session_${e.code || e.message}`); return; }

  const t0 = performance.now();
  const s = io(`${URL_}/widget`, { auth: { key: KEY, token }, transports: ['websocket'], reconnection: false, forceNew: true, timeout: 15000 });
  const ok = await new Promise((res) => { s.once('connect', () => res(true)); s.once('connect_error', (e) => { err(`socket_${e.message}`); res(false); }); });
  if (!ok) { stats.sockets_failed++; s.close(); return; }
  stats.sockets_ok++; stats.connect_ms.push(performance.now() - t0);

  for (let m = 0; m < MESSAGES; m++) {
    s.emit('page', { url: `${URL_}/loadtest/${i}/page-${m}`, title: `Page ${m}` });
    const t = performance.now();
    const ack = await new Promise((res) => { const to = setTimeout(() => res({ ok: false, code: 'ack_timeout' }), 15000); s.emit('message', { body: `Load test message ${m} from visitor ${i}` }, (a) => { clearTimeout(to); res(a); }); });
    if (ack?.ok) { stats.messages_ok++; stats.ack_ms.push(performance.now() - t); } else { stats.messages_failed++; err(`message_${ack?.code || 'error'}`); }
    await sleep(1000 + Math.random() * 2000);
  }
  await sleep(HOLD);
  s.close();
}

const started = Date.now();
console.log(`Load test → ${URL_}  key=${KEY}  visitors=${VISITORS}  messages=${MESSAGES}  rate=${RATE}/s  hold=${HOLD / 1000}s`);
const tick = setInterval(() => process.stdout.write(`\r sessions ${stats.sessions_ok}/${VISITORS}  sockets ${stats.sockets_ok}  messages ${stats.messages_ok}  errors ${Object.values(stats.errors).reduce((a, b) => a + b, 0)}   `), 1000);
const jobs = [];
for (let i = 0; i < VISITORS; i++) { jobs.push(visitor(i)); await sleep(1000 / RATE); }
await Promise.all(jobs);
clearInterval(tick);
const report = {
  duration_s: Math.round((Date.now() - started) / 1000), visitors: VISITORS,
  sessions_ok: stats.sessions_ok, sessions_failed: stats.sessions_failed, sockets_ok: stats.sockets_ok, sockets_failed: stats.sockets_failed,
  messages_ok: stats.messages_ok, messages_failed: stats.messages_failed,
  socket_connect_ms: { p50: pct(stats.connect_ms, 50), p95: pct(stats.connect_ms, 95), p99: pct(stats.connect_ms, 99) },
  message_ack_ms: { p50: pct(stats.ack_ms, 50), p95: pct(stats.ack_ms, 95), p99: pct(stats.ack_ms, 99), max: stats.ack_ms.length ? Math.round(Math.max(...stats.ack_ms)) : null },
  errors: stats.errors,
};
console.log('\n' + JSON.stringify(report, null, 2));
process.exit(stats.sockets_failed || stats.messages_failed ? 1 : 0);
