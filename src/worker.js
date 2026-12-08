import { initDb, migrate } from './db/index.js';
import { runLifecycleJobs } from './services/lifecycle.js';

/** Background worker: lifecycle, billing renewals, dunning, retention and deletions. Horizontally scalable (jobs are idempotent). */
const db = initDb();
await migrate(db);
const intervalMs = Number(process.env.WORKER_INTERVAL_MS || 5 * 60000);
async function tick() {
  const t = Date.now();
  try { console.log('[worker]', JSON.stringify(await runLifecycleJobs()), `${Date.now() - t}ms`); } catch (e) { console.error('[worker] failed', e); }
}
await tick();
if (!process.argv.includes('--once')) setInterval(tick, intervalMs);
else await db.destroy();
