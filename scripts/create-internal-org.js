/**
 * Creates (or converts) a platform-owned internal workspace on the Internal plan.
 * Usage: node scripts/create-internal-org.js --owner you@company.com --name "Group name" [--businesses "Brand A,Brand B"]
 * Nothing about your businesses is hardcoded — everything is passed in here or managed in the UI.
 */
import { initDb, migrate, db as _db } from '../src/db/index.js';
import { seedDefaults } from '../src/db/seed.js';
import { createOrganization } from '../src/services/orgs.js';
import { adminAssignPlan } from '../src/services/billing.js';
import { uuid } from '../src/lib/crypto.js';
import { now } from '../src/db/index.js';

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : null; };
const db = initDb(); await migrate(db); await seedDefaults();
const owner = await db('users').where({ email: String(arg('owner') || '').toLowerCase() }).first();
const admin = await db('users').where({ platform_role: 'super_admin' }).first();
if (!owner || !admin) { console.error('Owner must be a registered user and a super admin must exist (set PLATFORM_ADMIN_* and run seed).'); process.exit(1); }
const org = await createOrganization(owner, { name: arg('name') || 'Internal workspace' }, { isInternal: true });
await adminAssignPlan(org.id, { plan_code: 'internal' }, admin);
const names = (arg('businesses') || '').split(',').map((s) => s.trim()).filter(Boolean);
if (names.length) {
  await db('businesses').where({ org_id: org.id }).delete();
  for (const n of names) await db('businesses').insert({ id: uuid(), org_id: org.id, name: n, created_at: now() });
}
console.log(`Internal workspace created: ${org.name} (${org.id}) with ${names.length || 1} business(es).`);
await _db.destroy();
