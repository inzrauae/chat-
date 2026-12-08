/** Which Telegram group member handles which website chat (/take, /assign). */
export async function up(knex) {
  await knex.schema.createTable('telegram_assignments', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE').index();
    t.string('integration_id', 36).notNullable().references('integrations.id').onDelete('CASCADE');
    t.string('conversation_id', 36).notNullable().references('conversations.id').onDelete('CASCADE');
    t.string('tg_user_id', 40);       // known once the member has written in the group
    t.string('tg_username', 64);      // @username, used for mentions and /assign
    t.string('tg_name', 200);
    t.string('created_at', 32).notNullable();
    t.unique(['integration_id', 'conversation_id']);
  });
  // Stable chat number (#1, #2…) per Telegram connection, shown on forwarded messages and used by /take 12.
  await knex.schema.alterTable('telegram_links', (t) => { t.integer('ref'); });
  const pairs = await knex('telegram_links').select('integration_id', 'conversation_id').min({ first: 'created_at' })
    .groupBy('integration_id', 'conversation_id').orderBy('first');
  const next = {};
  for (const p of pairs) {
    next[p.integration_id] = (next[p.integration_id] || 0) + 1;
    await knex('telegram_links').where({ integration_id: p.integration_id, conversation_id: p.conversation_id }).update({ ref: next[p.integration_id] });
  }
}
export async function down(knex) {
  await knex.schema.dropTableIfExists('telegram_assignments');
  await knex.schema.alterTable('telegram_links', (t) => { t.dropColumn('ref'); });
}
