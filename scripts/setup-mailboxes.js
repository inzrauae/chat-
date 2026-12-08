/**
 * One-time setup: connect the company mailboxes (IMAP + SMTP) to the owner's workspace from the terminal.
 * The password is typed (hidden) at the prompt and saved encrypted, never written to a file.
 *
 * Usage (on the server, in the app folder):
 *   sudo -u chat node scripts/setup-mailboxes.js                      → the default company mailboxes
 *   sudo -u chat node scripts/setup-mailboxes.js admin@e-sms.lk ...   → only the addresses given
 *   sudo -u chat node scripts/setup-mailboxes.js --import-days 3      → also bring in the last 3 days of emails
 *                                                                      for mailboxes that are already connected
 *
 * Stops at the first failure so a wrong password can't trigger the mail server's brute-force block.
 */
import readline from 'node:readline';
import { initDb, migrate } from '../src/db/index.js';
import { config } from '../src/config.js';

const DEFAULTS = [
  ['admin@applantics.com', 'Applantics Support'],
  ['contact@applantics.com', 'Applantics Support'],
  ['admin@possystem.lk', 'POSSystem.lk Support'],
  ['contact@possystem.lk', 'POSSystem.lk Support'],
  ['info@attendancesystem.lk', 'AttendanceSystem.lk Support'],
];
const NAMES = { 'applantics.com': 'Applantics Support', 'possystem.lk': 'POSSystem.lk Support', 'e-sms.lk': 'e-SMS.lk Support', 'attendancesystem.lk': 'AttendanceSystem.lk Support' };

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(s); };
    rl.question(question, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
  });
}

const di = process.argv.indexOf('--import-days');
const importDays = di > 0 ? Math.max(0, Math.min(30, Number(process.argv[di + 1]) || 0)) : 0;
const args = process.argv.slice(2).map((a) => a.trim().toLowerCase()).filter((a) => a.includes('@'));
const list = args.length ? args.map((e) => [e, NAMES[e.split('@')[1]] || '']) : DEFAULTS;

const db = initDb(); await migrate(db);
const { saveMailbox, rewindMailbox } = await import('../src/services/emailinbox.js');

const ownerEmail = String(config.owner.email || '').toLowerCase();
const owner = ownerEmail && await db('users').where({ email: ownerEmail }).first();
if (!owner) { console.error(`Owner login ${ownerEmail || '(OWNER_EMAIL not set)'} not found. Start the app once first.`); process.exit(1); }
const org = await db('organizations').where({ owner_user_id: owner.id }).where((q) => q.whereNull('is_demo').orWhere('is_demo', false)).orderBy('created_at').first();
if (!org) { console.error('No workspace found for the owner. Start the app once first.'); process.exit(1); }

const connected = (await db('integrations').where({ org_id: org.id, type: 'email_inbox' }).select('id', 'config'))
  .map((r) => { try { return { id: r.id, email: JSON.parse(r.config).email }; } catch { return { id: r.id, email: null }; } });
const existing = new Set(connected.map((m) => m.email));
const todo = list.filter(([e]) => !existing.has(e));
for (const [e] of list) {
  if (!existing.has(e)) continue;
  if (!importDays) { console.log(`•  ${e} is already connected, skipped`); continue; }
  try {
    const n = await rewindMailbox(connected.find((m) => m.email === e).id, importDays);
    console.log(`📥 ${e}: ${n} email(s) from the last ${importDays} day(s) will be imported within a minute`);
  } catch (err) { console.log(`❌ ${e}: ${err.message}`); }
}
if (!todo.length) { console.log(importDays ? '\nThe running app imports them on its next check (within 60s). Newsletters and automatic mail are skipped.' : 'Nothing to do.'); process.exit(0); }

console.log(`Workspace: ${org.name}\nMailboxes to connect:\n${todo.map(([e]) => `   ${e}`).join('\n')}\n`);
const same = (await askHidden('Password (the same for all of them; leave empty to be asked for each): ')).trim();

let ok = 0;
for (const [email, display_name] of todo) {
  const password = same || (await askHidden(`Password for ${email}: `)).trim();
  if (!password) { console.log(`•  ${email}: no password, skipped`); continue; }
  process.stdout.write(`…  ${email}: checking SMTP + IMAP … `);
  try {
    await saveMailbox(org.id, { email, password, display_name, import_days: importDays }, owner);
    console.log('✅ connected');
    ok += 1;
  } catch (e) {
    console.log(`❌ ${e.message}`);
    console.log('\nStopped here so the mail server does not block this server for too many failed logins.');
    console.log('Check the password by logging in to webmail, then run the script again (connected mailboxes are skipped).');
    break;
  }
}
console.log(`\n${ok} mailbox(es) connected. The running app checks them every minute — no restart needed.`);
await new Promise((r) => setTimeout(r, 3000)); // let the first check finish
process.exit(0);
