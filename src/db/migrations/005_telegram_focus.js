/** Per-member "focus": the chat a Telegram member last picked (Reply/Note/Take), so plain typed messages go there. */
export async function up(knex) {
  await knex.schema.alterTable('telegram_members', (t) => {
    t.string('focus_kind', 10);            // reply | note
    t.string('focus_conversation_id', 36);
    t.string('focus_at', 32);
  });
}
export async function down(knex) {
  await knex.schema.alterTable('telegram_members', (t) => { t.dropColumn('focus_kind'); t.dropColumn('focus_conversation_id'); t.dropColumn('focus_at'); });
}
