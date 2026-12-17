/**
 * - files: photos and documents shared in chats (see services/files.js).
 * - visitors.city / region: visitor location from their IP address (country already existed).
 * - contacts: sales pipeline stage, deal value and the traffic source the customer first came from.
 * - tasks: follow-up reminders (call Nimal tomorrow 10am), optionally about a contact or a chat.
 */
export async function up(knex) {
  await knex.schema.createTable('files', (t) => {
    t.string('id', 64).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE').index();
    t.string('name', 200).notNullable();
    t.string('mime', 120).notNullable();
    t.integer('size').notNullable();
    t.string('path', 300).notNullable();
    t.string('uploader_type', 10).notNullable(); // visitor | agent
    t.string('uploader_id', 36);
    t.string('created_at', 32).notNullable();
  });
  await knex.schema.alterTable('visitors', (t) => { t.string('city', 100); t.string('region', 100); });
  await knex.schema.alterTable('contacts', (t) => {
    t.string('stage', 20).notNullable().defaultTo('new'); // new | interested | quotation | won | lost
    t.decimal('deal_value', 14, 2);
    t.string('stage_changed_at', 32);
    t.string('won_at', 32);
    t.string('owner_user_id', 36);
    t.string('source', 30); // first traffic source (organic, google_ads, meta_ads…)
    t.string('source_detail', 200);
    t.string('utm_campaign', 200);
  });
  await knex.schema.createTable('tasks', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE');
    t.string('contact_id', 36).references('contacts.id').onDelete('CASCADE');
    t.string('conversation_id', 36).references('conversations.id').onDelete('SET NULL');
    t.string('title', 300).notNullable();
    t.string('due_at', 32).notNullable();
    t.string('assigned_user_id', 36);
    t.string('created_by', 36);
    t.string('done_at', 32);
    t.string('notified_at', 32);
    t.string('created_at', 32).notNullable();
    t.index(['org_id', 'due_at']);
  });
  // Contacts made from website visitors: the source of their earliest visit.
  const rows = await knex('visitors').whereNotNull('contact_id').whereNotNull('source').whereNot('source', 'bot').orderBy('created_at', 'asc')
    .select('contact_id', 'source', 'source_detail', 'utm_campaign');
  const seen = new Set();
  for (const v of rows) {
    if (seen.has(v.contact_id)) continue;
    seen.add(v.contact_id);
    await knex('contacts').where({ id: v.contact_id }).whereNull('source').update({ source: v.source, source_detail: v.source_detail, utm_campaign: v.utm_campaign });
  }
}

export async function down(knex) {
  await knex.schema.dropTable('tasks');
  await knex.schema.alterTable('contacts', (t) => { for (const c of ['stage', 'deal_value', 'stage_changed_at', 'won_at', 'owner_user_id', 'source', 'source_detail', 'utm_campaign']) t.dropColumn(c); });
  await knex.schema.alterTable('visitors', (t) => { t.dropColumn('city'); t.dropColumn('region'); });
  await knex.schema.dropTable('files');
}
