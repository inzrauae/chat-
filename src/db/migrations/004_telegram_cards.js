/** Telegram cards with inline buttons, known group members, and update de-duplication. */
export async function up(knex) {
  await knex.schema.alterTable('telegram_links', (t) => {
    t.string('kind', 20).defaultTo('message'); // message | reply_prompt | note_prompt | echo
    t.string('message_id', 36);                // our messages.id shown on this card (used to redraw it)
  });
  await knex.schema.createTable('telegram_members', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE').index();
    t.string('integration_id', 36).notNullable().references('integrations.id').onDelete('CASCADE');
    t.string('tg_user_id', 40).notNullable();
    t.string('tg_username', 64);
    t.string('tg_name', 200);
    t.string('last_seen_at', 32);
    t.string('created_at', 32).notNullable();
    t.unique(['integration_id', 'tg_user_id']);
  });
  await knex.schema.createTable('telegram_updates', (t) => {
    t.string('integration_id', 36).notNullable().references('integrations.id').onDelete('CASCADE');
    t.bigInteger('update_id').notNullable();
    t.string('created_at', 32).notNullable();
    t.primary(['integration_id', 'update_id']);
  });
}
export async function down(knex) {
  await knex.schema.dropTableIfExists('telegram_updates');
  await knex.schema.dropTableIfExists('telegram_members');
  await knex.schema.alterTable('telegram_links', (t) => { t.dropColumn('kind'); t.dropColumn('message_id'); });
}
