/**
 * Visits keep the exact page the visitor came from (the referrer: google.lk, l.facebook.com, chatgpt.com…), so the Visitors page can show
 * where each past visit came from, not only the source group. Older visits: the visitor's saved referrer belongs to their latest visit.
 */
export async function up(knex) {
  await knex.schema.alterTable('visits', (t) => { t.string('referrer', 1000); t.index(['visitor_id', 'created_at']); });
  const rows = await knex('visitors').whereNotNull('referrer').where('referrer', '!=', '').select('id', 'referrer', 'source');
  for (const v of rows) {
    const last = await knex('visits').where({ visitor_id: v.id }).orderBy('created_at', 'desc').first('id', 'source');
    if (last && (last.source === v.source || !v.source)) await knex('visits').where({ id: last.id }).update({ referrer: v.referrer });
  }
}

export async function down(knex) {
  await knex.schema.alterTable('visits', (t) => { t.dropIndex(['visitor_id', 'created_at']); t.dropColumn('referrer'); });
}
