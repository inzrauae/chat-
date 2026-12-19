/**
 * Watchdog: keeps chat.applantics.com running smoothly. Run every minute by deploy/applantics-watchdog.timer (as root, so it can restart services).
 *
 * Checks, every minute:
 *  - the app answers http://127.0.0.1:PORT/healthz (the app and its database). 3 failures in a row → restart the app.
 *  - the public address APP_URL/healthz works (Nginx, HTTPS certificate). 3 failures in a row → reload / restart Nginx.
 *  - the disk is not almost full, and last night's backup was made.
 * Problems and recoveries are posted in the Telegram support group (the bot connected in Integrations → Telegram).
 * State (failure counts, what was already reported) is kept in data/watchdog.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { config } from '../src/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE = path.join(ROOT, 'data', 'watchdog.json');
const BACKUPS = path.join(ROOT, 'backups');
const FAILS = 3; // failures in a row before acting
const state = (() => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; } })();
const save = () => { try { fs.writeFileSync(STATE, JSON.stringify(state)); } catch {} };
const log = (...a) => console.log('[watchdog]', ...a);
const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 60000 }).trim(); } catch (e) { return `failed: ${e.message.split('\n')[0]}`; } };

async function ok(url) {
  try { const r = await fetch(url, { signal: AbortSignal.timeout(10000) }); return r.ok && (await r.json()).ok === true; } catch { return false; }
}

/** Post in the Telegram support group of every workspace with a connected bot. Read straight from the database, so it works while the app is down. */
async function alert(text) {
  log(text);
  let targets = [];
  try {
    const db = new Database(path.resolve(ROOT, config.db.sqliteFile), { readonly: true, fileMustExist: true });
    targets = db.prepare("select config from integrations where type = 'telegram' and is_active = 1").all().map((r) => JSON.parse(r.config || '{}')).filter((c) => c.bot_token && c.chat_id);
    db.close();
  } catch (e) { log('cannot read the Telegram settings:', e.message); }
  const seen = new Set();
  for (const c of targets) {
    if (seen.has(`${c.bot_token}:${c.chat_id}`)) continue; seen.add(`${c.bot_token}:${c.chat_id}`);
    await fetch(`https://api.telegram.org/bot${c.bot_token}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ chat_id: c.chat_id, text: `🛠 chat.applantics.com\n${text}`, disable_web_page_preview: true }) }).catch((e) => log('Telegram failed:', e.message));
  }
}

/** One check: count failures, act after FAILS in a row, report once when it breaks and once when it is back. */
async function check(name, good, fix, label) {
  const s = (state[name] ||= { fails: 0, down: false });
  if (good) {
    if (s.down) await alert(`✅ ${label} is working again.`);
    Object.assign(s, { fails: 0, down: false }); return;
  }
  s.fails += 1; log(`${name} failed (${s.fails} in a row)`);
  if (s.fails === FAILS) {
    const done = fix();
    s.down = true;
    await alert(`⚠️ ${label} was not answering for ${FAILS} minutes. ${done}`);
  } else if (s.fails > FAILS && s.fails % 15 === 0) {
    await alert(`🚨 ${label} is still down after ${s.fails} minutes. ${fix()} Please check the server.`);
  }
}

const port = config.port || 3000;
const appOk = await ok(`http://127.0.0.1:${port}/healthz`);
await check('app', appOk, () => { const r = sh('systemctl', ['restart', 'applantics-chat']); return r.startsWith('failed') ? `Restart ${r}.` : 'The chat was restarted automatically.'; }, 'The chat app');

// The public address only matters if the app itself is fine (otherwise it fails for the same reason).
if (appOk && /^https:/.test(config.appUrl || '')) {
  await check('public', await ok(`${config.appUrl.replace(/\/$/, '')}/healthz`), () => {
    const t = sh('nginx', ['-t']); if (t.startsWith('failed')) return 'The web server (Nginx) settings have an error, so it was not restarted.';
    const r = sh('systemctl', ['restart', 'nginx']); return r.startsWith('failed') ? `Web server restart ${r}.` : 'The web server (Nginx) was restarted automatically.';
  }, 'The website address');
}

// Disk space and last night's backup: checked once an hour, reported once a day at most.
const hour = new Date().toISOString().slice(0, 13);
if (state.hourly !== hour) {
  state.hourly = hour;
  const day = hour.slice(0, 10);
  const used = Number((sh('df', ['--output=pcent', ROOT]).split('\n')[1] || '').replace(/\D/g, ''));
  if (used >= 90 && state.diskDay !== day) { state.diskDay = day; await alert(`💾 The server disk is ${used}% full. Old backups and logs may need clearing.`); }
  let newest = 0;
  try { for (const f of fs.readdirSync(BACKUPS)) if (f.endsWith('.sqlite')) newest = Math.max(newest, fs.statSync(path.join(BACKUPS, f)).mtimeMs); } catch {}
  if (Date.now() - newest > 26 * 3600000 && state.backupDay !== day) { state.backupDay = day; await alert('💾 No database backup was made in the last 26 hours. Check the nightly backup.'); }
}
save();
