/**
 * What happened to each campaign email after it was sent:
 * - delivered / bounced / complained: reported by Amazon SES through Amazon SNS (matched by SES's message id);
 * - opened: a tiny image in the email, loaded when it is opened (approximate: some mail apps load it for privacy, some block it);
 * - clicked: links in the email go through our link first (counted), then on to the website with utm tags (Traffic sources: email).
 */
export async function up(knex) {
  await knex.schema.alterTable('email_campaign_recipients', (t) => {
    t.string('ses_message_id', 120).index();
    t.string('delivered_at', 32);
    t.string('bounced_at', 32); t.string('bounce_type', 20); t.string('bounce_reason', 500);
    t.string('complained_at', 32);
    t.string('opened_at', 32); t.integer('open_count').notNullable().defaultTo(0);
    t.string('clicked_at', 32); t.integer('click_count').notNullable().defaultTo(0); t.string('last_click_url', 1000);
  });
}
export async function down(knex) {
  await knex.schema.alterTable('email_campaign_recipients', (t) => {
    for (const c of ['ses_message_id', 'delivered_at', 'bounced_at', 'bounce_type', 'bounce_reason', 'complained_at', 'opened_at', 'open_count', 'clicked_at', 'click_count', 'last_click_url']) t.dropColumn(c);
  });
}
