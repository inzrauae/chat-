/** Tracks which agent replies / transcripts were already emailed to the visitor (workspace SMTP). */
export async function up(knex) {
  await knex.schema.alterTable('conversations', (t) => {
    t.string('visitor_emailed_at', 32);
    t.string('transcript_emailed_at', 32);
  });
}
export async function down(knex) {
  await knex.schema.alterTable('conversations', (t) => { t.dropColumn('visitor_emailed_at'); t.dropColumn('transcript_emailed_at'); });
}
