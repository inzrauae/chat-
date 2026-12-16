/** Facebook Messenger + Instagram Direct: conversations can belong to a connected Facebook Page; messages keep Meta's message id; visitors keep their page-scoped Meta id. */
export async function up(knex) {
  await knex.schema.alterTable('conversations', (t) => {
    t.string('meta_id', 36).index(); // integrations.id of type meta_page
  });
  await knex.schema.alterTable('messages', (t) => {
    t.string('meta_mid', 255).index(); // Messenger / Instagram message id (m_… / aWdf…) this message came from or was sent as
  });
  await knex.schema.alterTable('visitors', (t) => {
    t.string('social_id', 100).index(); // "fb:<PSID>" or "ig:<IGSID>"
  });
}

export async function down(knex) {
  await knex.schema.alterTable('visitors', (t) => { t.dropColumn('social_id'); });
  await knex.schema.alterTable('messages', (t) => { t.dropColumn('meta_mid'); });
  await knex.schema.alterTable('conversations', (t) => { t.dropColumn('meta_id'); });
}
