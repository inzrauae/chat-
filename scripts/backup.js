/**
 * Online backup of the SQLite database (safe while the app is running).
 * Usage: node scripts/backup.js [backupDir] [keepDays]
 * Cron (daily 02:30): 30 2 * * * cd /opt/applantics-chat && /usr/bin/node scripts/backup.js /opt/applantics-chat/backups 14
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from '../src/config.js';

if (config.db.client !== 'sqlite') { console.error('Backups with this script are for SQLite only.'); process.exit(1); }
const dir = path.resolve(process.argv[2] || './backups');
const keepDays = Number(process.argv[3] || 14);
fs.mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
const target = path.join(dir, `applantics-${stamp}.sqlite`);
const db = new Database(path.resolve(config.db.sqliteFile), { readonly: true });
await db.backup(target);
db.close();
for (const f of fs.readdirSync(dir)) {
  const p = path.join(dir, f);
  if (f.startsWith('applantics-') && f.endsWith('.sqlite') && Date.now() - fs.statSync(p).mtimeMs > keepDays * 86400000) fs.unlinkSync(p);
}
console.log(`Backup written: ${target}`);
