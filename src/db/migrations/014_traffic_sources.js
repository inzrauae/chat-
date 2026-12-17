import { classifySource } from '../../lib/traffic.js';

/** Traffic sources: where each website visit came from (organic search, Google Ads, Facebook ads, social, direct…). */
export async function up(knex) {
  await knex.schema.alterTable('visitors', (t) => {
    t.string('source', 30); // latest visit's source, see src/lib/traffic.js
    t.string('source_detail', 200); // e.g. google.com, facebook, the utm_source
    t.string('utm_campaign', 200);
    t.string('landing_url', 1000);
  });
  await knex.schema.alterTable('conversations', (t) => { t.string('source', 30); }); // the visitor's source when the chat started
  await knex.schema.createTable('visits', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE');
    t.string('website_id', 36).notNullable().references('websites.id').onDelete('CASCADE');
    t.string('visitor_id', 36).references('visitors.id').onDelete('CASCADE');
    t.string('source', 30).notNullable();
    t.string('source_detail', 200);
    t.string('utm_campaign', 200);
    t.string('landing_url', 1000);
    t.string('created_at', 32).notNullable();
    t.index(['org_id', 'created_at']);
  });
  // Existing visitors: classify from the referrer saved on their first visit.
  const rows = await knex('visitors').select('id', 'referrer', 'current_url');
  for (const v of rows) {
    const c = classifySource({ url: v.current_url || '', referrer: v.referrer || '' });
    await knex('visitors').where({ id: v.id }).update({ source: c.source, source_detail: c.detail });
  }
  await knex.raw('UPDATE conversations SET source = (SELECT source FROM visitors WHERE visitors.id = conversations.visitor_id) WHERE visitor_id IS NOT NULL');
}

export async function down(knex) {
  await knex.schema.dropTable('visits');
  await knex.schema.alterTable('conversations', (t) => { t.dropColumn('source'); });
  await knex.schema.alterTable('visitors', (t) => { for (const c of ['source', 'source_detail', 'utm_campaign', 'landing_url']) t.dropColumn(c); });
}
