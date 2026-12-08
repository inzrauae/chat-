import { initDb, migrate } from '../src/db/index.js';
import { seedDefaults } from '../src/db/seed.js';
import { config } from '../src/config.js';
const db = initDb();
await migrate(db);
await seedDefaults();
console.log(`Seed complete (plans, add-ons, content, status page${config.seedDemo ? ', demo workspace' : ''}, platform admin from env).`);
await db.destroy();
