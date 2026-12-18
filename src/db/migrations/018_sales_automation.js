/**
 * Sales pipeline automation: why a contact is in its stage (manual, or which automatic rule moved it),
 * so a lead that was moved to Lost automatically can come back when the customer replies again.
 */
export async function up(knex) {
  await knex.schema.alterTable('contacts', (t) => { t.string('stage_reason', 30); });
}
export async function down(knex) {
  await knex.schema.alterTable('contacts', (t) => { t.dropColumn('stage_reason'); });
}
