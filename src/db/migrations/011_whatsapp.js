/** WhatsApp Cloud API channel: conversations can belong to a connected WhatsApp number; messages keep WhatsApp's message id. */
export async function up(knex) {
  await knex.schema.alterTable('conversations', (t) => {
    t.string('whatsapp_id', 36).index(); // integrations.id of type whatsapp_cloud
  });
  await knex.schema.alterTable('messages', (t) => {
    t.string('wa_message_id', 128).index(); // WhatsApp message id (wamid…) this message came from or was sent as
  });
}

export async function down(knex) {
  await knex.schema.alterTable('messages', (t) => { t.dropColumn('wa_message_id'); });
  await knex.schema.alterTable('conversations', (t) => { t.dropColumn('whatsapp_id'); });
}
