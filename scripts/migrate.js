import { initDb, migrate } from '../src/db/index.js';
const db = initDb();
await migrate(db);
console.log('Migrations complete');
await db.destroy();
