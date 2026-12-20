/**
 * SMS campaigns (sent through the workspace's e-SMS.lk account) and email marketing campaigns (sent from a connected mailbox),
 * plus the email opt-out of contacts who clicked "unsubscribe".
 */
export async function up(knex) {
  await knex.schema.createTable('sms_campaigns', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE').index();
    t.string('name', 200).notNullable();
    t.string('sender_id', 20).notNullable(); // the e-SMS.lk sender name (mask)
    t.text('message').notNullable();
    t.text('audience'); // JSON filters, as for WhatsApp campaigns
    t.integer('total_count').notNullable().defaultTo(0);
    t.integer('units'); // SMS credits charged by e-SMS.lk
    t.decimal('cost', 12, 2);
    t.string('status', 20).notNullable(); // sent | failed
    t.string('esms_uid', 64); // e-SMS.lk campaign id
    t.string('error', 500);
    t.string('created_by', 36);
    t.string('created_at', 32).notNullable();
  });
  await knex.schema.createTable('email_campaigns', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE').index();
    t.string('mailbox_id', 36).notNullable(); // integrations.id of type email_inbox (the sending address)
    t.string('name', 200).notNullable();
    t.string('subject', 300).notNullable();
    t.text('body').notNullable(); // plain text; {name} is filled per recipient
    t.text('audience');
    t.integer('per_hour').notNullable().defaultTo(100); // sending pace, so the mail server does not block the account
    t.string('status', 20).notNullable().defaultTo('draft'); // draft | sending | paused | done | cancelled
    t.string('last_error', 500);
    for (const c of ['total', 'sent', 'failed']) t.integer(`${c}_count`).notNullable().defaultTo(0);
    t.string('created_by', 36);
    t.string('created_at', 32).notNullable();
    t.string('started_at', 32);
    t.string('finished_at', 32);
    t.string('updated_at', 32);
  });
  await knex.schema.createTable('email_campaign_recipients', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().index();
    t.string('campaign_id', 36).notNullable().references('email_campaigns.id').onDelete('CASCADE').index();
    t.string('contact_id', 36);
    t.string('email', 320).notNullable();
    t.string('name', 200);
    t.string('status', 20).notNullable().defaultTo('queued'); // queued | sent | failed
    t.string('error', 500);
    t.string('sent_at', 32);
    t.unique(['campaign_id', 'email']);
    t.index(['campaign_id', 'status']);
  });
  await knex.schema.alterTable('contacts', (t) => {
    t.boolean('email_opt_out').notNullable().defaultTo(false); // clicked "unsubscribe" in a marketing email
    t.string('email_opt_out_at', 32);
  });
}

export async function down(knex) {
  await knex.schema.alterTable('contacts', (t) => { t.dropColumn('email_opt_out'); t.dropColumn('email_opt_out_at'); });
  await knex.schema.dropTable('email_campaign_recipients');
  await knex.schema.dropTable('email_campaigns');
  await knex.schema.dropTable('sms_campaigns');
}
