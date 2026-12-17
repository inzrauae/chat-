/** WhatsApp marketing campaigns: approved Meta templates sent to a chosen audience, with delivery tracking and opt-outs. */
export async function up(knex) {
  await knex.schema.createTable('wa_campaigns', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE').index();
    t.string('integration_id', 36).notNullable(); // integrations.id of type whatsapp_cloud (the sending number)
    t.string('name', 200).notNullable();
    t.string('template_name', 512).notNullable();
    t.string('template_language', 20).notNullable();
    t.string('template_category', 30);
    t.text('template_body'); // the template text with {{1}} placeholders, kept for previews and the inbox
    t.text('variables'); // JSON array: one value per {{n}}; "{name}" is replaced with the contact's name
    t.string('header_image_url', 1000);
    t.text('audience'); // JSON { tags: [], website_id }
    t.string('status', 20).notNullable().defaultTo('draft'); // draft | scheduled | sending | paused | done | cancelled
    t.string('scheduled_at', 32);
    t.string('started_at', 32);
    t.string('finished_at', 32);
    t.string('last_error', 500);
    for (const c of ['total', 'sent', 'delivered', 'read', 'replied', 'failed']) t.integer(`${c}_count`).notNullable().defaultTo(0);
    t.string('created_by', 36);
    t.string('created_at', 32).notNullable();
    t.string('updated_at', 32);
  });
  await knex.schema.createTable('wa_campaign_recipients', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().index();
    t.string('campaign_id', 36).notNullable().references('wa_campaigns.id').onDelete('CASCADE').index();
    t.string('contact_id', 36);
    t.string('phone', 20).notNullable(); // digits with country code, as WhatsApp expects
    t.string('name', 200);
    t.string('status', 20).notNullable().defaultTo('queued'); // queued | sent | delivered | read | failed
    t.string('wamid', 128).index();
    t.string('error', 500);
    t.string('sent_at', 32); t.string('delivered_at', 32); t.string('read_at', 32); t.string('replied_at', 32);
    t.unique(['campaign_id', 'phone']);
    t.index(['org_id', 'phone']);
  });
  await knex.schema.alterTable('contacts', (t) => {
    t.boolean('wa_opt_out').notNullable().defaultTo(false); // replied STOP: no more marketing messages
    t.string('wa_opt_out_at', 32);
  });
}

export async function down(knex) {
  await knex.schema.alterTable('contacts', (t) => { t.dropColumn('wa_opt_out'); t.dropColumn('wa_opt_out_at'); });
  await knex.schema.dropTable('wa_campaign_recipients');
  await knex.schema.dropTable('wa_campaigns');
}
