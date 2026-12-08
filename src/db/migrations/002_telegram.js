/** Telegram: maps each forwarded Telegram message to the conversation it came from, so replies route back. */
export async function up(knex) {
  await knex.schema.createTable('telegram_links', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE').index();
    t.string('integration_id', 36).notNullable().references('integrations.id').onDelete('CASCADE');
    t.string('chat_id', 40).notNullable();
    t.bigInteger('tg_message_id').notNullable();
    t.string('conversation_id', 36).notNullable().references('conversations.id').onDelete('CASCADE');
    t.string('created_at', 32).notNullable();
    t.unique(['integration_id', 'chat_id', 'tg_message_id']);
  });
}
export async function down(knex) { await knex.schema.dropTableIfExists('telegram_links'); }
