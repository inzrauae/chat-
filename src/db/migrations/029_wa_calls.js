/**
 * WhatsApp calls (Cloud API Calling): a customer calls the business number on WhatsApp, the dashboard rings for the team and
 * an agent answers in the browser. One row per call, its id is Meta's call id (wacid…).
 */
export async function up(knex) {
  await knex.schema.createTable('wa_calls', (t) => {
    t.string('id', 200).primary(); // Meta call id
    t.string('org_id', 36).notNullable().index();
    t.string('whatsapp_id', 36); // integrations row (the WhatsApp number)
    t.string('conversation_id', 36).index();
    t.string('visitor_id', 36);
    t.string('phone', 30); t.string('name', 200);
    t.string('direction', 20).notNullable().defaultTo('in');
    t.string('status', 20).notNullable(); // ringing | answering | connected | ended | missed | failed
    t.text('offer_sdp'); // the caller's offer, kept while it rings
    t.string('answered_by', 36); t.string('answered_name', 100);
    t.string('connected_at', 32); t.string('ended_at', 32); t.integer('duration'); // seconds, from Meta
    t.string('error', 500);
    t.string('created_at', 32).notNullable(); t.string('updated_at', 32);
    t.index(['org_id', 'status']);
  });
}

export async function down(knex) {
  await knex.schema.dropTableIfExists('wa_calls');
}
