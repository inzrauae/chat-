/**
 * Lead autopilot also emails the new leads that come in from your websites (chat visitors who left their email):
 * - lead_autopilots.web_leads: null = off, '*' = every website, or one website's id;
 * - lead_autopilots.web_leads_since: only leads that came in after it was switched on.
 */
export async function up(knex) {
  await knex.schema.alterTable('lead_autopilots', (t) => { t.string('web_leads', 36); t.string('web_leads_since', 32); });
}
export async function down(knex) {
  await knex.schema.alterTable('lead_autopilots', (t) => { t.dropColumn('web_leads'); t.dropColumn('web_leads_since'); });
}
