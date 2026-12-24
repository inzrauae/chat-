import fs from 'node:fs';
import path from 'node:path';
import knexFactory from 'knex';
import { config } from '../config.js';
import * as m001 from './migrations/001_core.js';
import * as m002 from './migrations/002_telegram.js';
import * as m003 from './migrations/003_telegram_assign.js';
import * as m004 from './migrations/004_telegram_cards.js';
import * as m005 from './migrations/005_telegram_focus.js';
import * as m006 from './migrations/006_visitor_phone.js';
import * as m007 from './migrations/007_message_sender_name.js';
import * as m008 from './migrations/008_email_tracking.js';
import * as m009 from './migrations/009_web_push.js';
import * as m010 from './migrations/010_email_inbox.js';
import * as m011 from './migrations/011_whatsapp.js';
import * as m012 from './migrations/012_meta_messaging.js';
import * as m013 from './migrations/013_wa_campaigns.js';
import * as m014 from './migrations/014_traffic_sources.js';
import * as m015 from './migrations/015_backfill_visits.js';
import * as m016 from './migrations/016_traffic_cleanup.js';
import * as m017 from './migrations/017_files_geo_pipeline.js';
import * as m018 from './migrations/018_sales_automation.js';
import * as m019 from './migrations/019_erp_documents.js';
import * as m020 from './migrations/020_ai_sources.js';
import * as m021 from './migrations/021_visit_referrer.js';
import * as m022 from './migrations/022_traffic_fixes.js';
import * as m023 from './migrations/023_ad_conversions.js';
import * as m024 from './migrations/024_utm_term.js';
import * as m025 from './migrations/025_visitor_fb_ids.js';
import * as m026 from './migrations/026_sms_email_campaigns.js';
import * as m027 from './migrations/027_lead_finder.js';
import * as m028 from './migrations/028_overture_places.js';
import * as m029 from './migrations/029_wa_calls.js';
import * as m030 from './migrations/030_visitor_pages.js';
import * as m031 from './migrations/031_lead_autopilot.js';
import * as m032 from './migrations/032_email_tracking.js';
import * as m033 from './migrations/033_autopilot_manual_leads.js';
import * as m034 from './migrations/034_autopilot_web_leads.js';
import * as m035 from './migrations/035_autopilot_web_existing.js';
import * as m036 from './migrations/036_email_verifications.js';
import * as m037 from './migrations/037_email_verifier.js';
import * as m038 from './migrations/038_visitor_wa_user_id.js';

/** Live binding: every module imports `db` and sees the active connection. */
export let db = null;

export function createKnex(opts = {}) {
  const client = opts.client || config.db.client;
  if (client === 'pg') {
    return knexFactory({ client: 'pg', connection: opts.url || config.db.url, pool: { min: 2, max: 20 } });
  }
  const filename = opts.filename || config.db.sqliteFile;
  if (filename !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
  return knexFactory({
    client: 'better-sqlite3',
    connection: { filename },
    useNullAsDefault: true,
    pool: {
      min: 1, max: 1,
      afterCreate: (conn, done) => { conn.pragma('foreign_keys = ON'); conn.pragma('journal_mode = WAL'); done(); },
    },
  });
}

export function initDb(opts) {
  db = createKnex(opts);
  return db;
}

const migrations = { '001_core': m001, '002_telegram': m002, '003_telegram_assign': m003, '004_telegram_cards': m004, '005_telegram_focus': m005, '006_visitor_phone': m006, '007_message_sender_name': m007, '008_email_tracking': m008, '009_web_push': m009, '010_email_inbox': m010, '011_whatsapp': m011, '012_meta_messaging': m012, '013_wa_campaigns': m013, '014_traffic_sources': m014, '015_backfill_visits': m015, '016_traffic_cleanup': m016, '017_files_geo_pipeline': m017, '018_sales_automation': m018, '019_erp_documents': m019, '020_ai_sources': m020, '021_visit_referrer': m021, '022_traffic_fixes': m022, '023_ad_conversions': m023, '024_utm_term': m024, '025_visitor_fb_ids': m025, '026_sms_email_campaigns': m026, '027_lead_finder': m027, '028_overture_places': m028, '029_wa_calls': m029, '030_visitor_pages': m030, '031_lead_autopilot': m031, '032_email_tracking': m032, '033_autopilot_manual_leads': m033, '034_autopilot_web_leads': m034, '035_autopilot_web_existing': m035, '036_email_verifications': m036, '037_email_verifier': m037, '038_visitor_wa_user_id': m038 };
const migrationSource = {
  getMigrations: async () => Object.keys(migrations),
  getMigrationName: (n) => n,
  getMigration: async (n) => migrations[n],
};

export async function migrate(k = db) {
  await k.migrate.latest({ migrationSource });
}

/** JSON helpers: JSON is stored as TEXT so the same schema runs on SQLite and PostgreSQL. */
export const toJson = (v) => (v === undefined ? undefined : JSON.stringify(v ?? null));
export const fromJson = (v, d = null) => {
  if (v === null || v === undefined || v === '') return d;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return d; }
};
export { clock } from "../lib/clock.js";
import { clock as _c } from "../lib/clock.js";
export const now = () => _c.iso();
