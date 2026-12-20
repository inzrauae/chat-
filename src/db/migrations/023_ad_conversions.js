/**
 * Won sales are reported back to the ads that brought them: Meta (Conversions API) gets a Purchase event, Google Ads reads
 * a conversions file. The contact remembers when its sale reached Meta, or why it could not.
 */
export async function up(knex) {
  await knex.schema.alterTable('contacts', (t) => { t.string('meta_sent_at', 32); t.string('meta_error', 300); t.integer('meta_tries').defaultTo(0); t.index(['org_id', 'won_at']); });
}

export async function down(knex) {
  await knex.schema.alterTable('contacts', (t) => { t.dropIndex(['org_id', 'won_at']); t.dropColumn('meta_sent_at'); t.dropColumn('meta_error'); t.dropColumn('meta_tries'); });
}
