/** Visitors can leave a WhatsApp / phone number in the pre-chat form. */
export async function up(knex) {
  await knex.schema.alterTable('visitors', (t) => { t.string('phone', 50); });
}
export async function down(knex) {
  await knex.schema.alterTable('visitors', (t) => { t.dropColumn('phone'); });
}
