/** Email inbox channel: conversations can belong to a connected mailbox; messages keep their email Message-ID for threading. */
export async function up(knex) {
  await knex.schema.alterTable('conversations', (t) => {
    t.string('mailbox_id', 36).index(); // integrations.id of type email_inbox
  });
  await knex.schema.alterTable('messages', (t) => {
    t.string('email_message_id', 255).index(); // RFC 5322 Message-ID of the email this message came from or was sent as
  });
}

export async function down(knex) {
  await knex.schema.alterTable('messages', (t) => { t.dropColumn('email_message_id'); });
  await knex.schema.alterTable('conversations', (t) => { t.dropColumn('mailbox_id'); });
}
