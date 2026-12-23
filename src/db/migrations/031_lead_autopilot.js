/**
 * Lead autopilot: keeps searching for new businesses (Lead finder) by a list of business types and districts, and emails each
 * new business that publishes an email address, through Amazon SES, from a chosen mailbox, with a chosen (designed) email.
 * - lead_autopilots: one row per autopilot (e.g. one per product: POS, SMS, attendance).
 * - lead_searches.autopilot_id: the searches an autopilot started.
 * - email_campaigns.autopilot_id: the autopilot's rolling campaign (it stays open; new businesses are added to it as they are found).
 * - email_campaign_recipients.created_at: when the address was queued, for the autopilot's daily limit.
 * - found_leads.outreach: what the autopilot did with the business (queued, or why it was skipped).
 */
export async function up(knex) {
  await knex.schema.createTable('lead_autopilots', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE').index();
    t.string('name', 200).notNullable();
    t.string('status', 20).notNullable().defaultTo('running'); // running | paused
    t.text('categories').notNullable(); // JSON: Lead finder CATEGORIES keys
    t.text('areas').notNullable(); // JSON: district codes (LK-11…) or LK
    t.string('source', 20).notNullable().defaultTo('all');
    t.string('keyword', 120);
    t.string('mailbox_id', 36).notNullable(); // integrations.id of type email_inbox: the From address
    t.string('website_id', 36); // new contacts belong to this website
    t.string('design', 40); // public/email/designs/<design>.html, or null for a plain message
    t.string('subject', 300).notNullable();
    t.text('body').notNullable();
    t.integer('per_day').notNullable().defaultTo(100); // new businesses emailed per 24 hours at most
    t.integer('per_hour').notNullable().defaultTo(50); // sending pace
    t.integer('repeat_days').notNullable().defaultTo(30); // after the last search, start the round again (finds only new businesses)
    t.string('campaign_id', 36); // email_campaigns.id of its rolling campaign
    t.text('state'); // JSON: { next, round, round_started_at, round_done_at }
    t.string('last_error', 500);
    t.string('created_by', 36);
    t.string('created_at', 32).notNullable();
    t.string('updated_at', 32);
  });
  await knex.schema.alterTable('lead_searches', (t) => { t.string('autopilot_id', 36).index(); });
  await knex.schema.alterTable('email_campaigns', (t) => { t.string('autopilot_id', 36).index(); });
  await knex.schema.alterTable('email_campaign_recipients', (t) => { t.string('created_at', 32); });
  await knex.schema.alterTable('found_leads', (t) => { t.string('outreach', 30); });
}

export async function down(knex) {
  await knex.schema.alterTable('found_leads', (t) => { t.dropColumn('outreach'); });
  await knex.schema.alterTable('email_campaign_recipients', (t) => { t.dropColumn('created_at'); });
  await knex.schema.alterTable('email_campaigns', (t) => { t.dropColumn('autopilot_id'); });
  await knex.schema.alterTable('lead_searches', (t) => { t.dropColumn('autopilot_id'); });
  await knex.schema.dropTableIfExists('lead_autopilots');
}
