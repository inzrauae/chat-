/** Facebook's browser IDs (_fbp and _fbc cookies on the website), sent with a lead to Meta's Conversions API so it can match the person. */
export async function up(knex) {
  await knex.schema.alterTable('visitors', (t) => { t.string('fbp', 200); t.string('fbc', 300); });
}
export async function down(knex) {
  await knex.schema.alterTable('visitors', (t) => { t.dropColumn('fbp'); t.dropColumn('fbc'); });
}
