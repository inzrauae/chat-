/** WhatsApp's own id for a customer (user_id). Meta may leave the phone number out of a message sent from the WhatsApp Business app and give only this id. */
export async function up(knex) {
  await knex.schema.alterTable('visitors', (t) => { t.string('wa_user_id', 150).index(); });
}
export async function down(knex) {
  await knex.schema.alterTable('visitors', (t) => { t.dropColumn('wa_user_id'); });
}
