/**
 * Lead autopilot also emails the businesses found in Lead finder by hand (searches it did not start), for its business types:
 * - lead_autopilots.use_manual: on by default;
 * - found_leads.autopilot_id: the autopilot that took a business (its own search, or a hand search), so it is emailed once.
 */
export async function up(knex) {
  await knex.schema.alterTable('lead_autopilots', (t) => { t.boolean('use_manual').notNullable().defaultTo(true); });
  await knex.schema.alterTable('found_leads', (t) => { t.string('autopilot_id', 36).index(); });
}
export async function down(knex) {
  await knex.schema.alterTable('found_leads', (t) => { t.dropColumn('autopilot_id'); });
  await knex.schema.alterTable('lead_autopilots', (t) => { t.dropColumn('use_manual'); });
}
