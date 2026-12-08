/** Display name of the person who sent a message when there is no dashboard user (e.g. a Telegram team member). */
export async function up(knex) {
  await knex.schema.alterTable('messages', (t) => { t.string('sender_name', 100); });
}
export async function down(knex) {
  await knex.schema.alterTable('messages', (t) => { t.dropColumn('sender_name'); });
}
