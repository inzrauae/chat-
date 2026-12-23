/** Lead autopilot: also email the website leads and customers already in Contacts (not only new ones). */
export async function up(knex) {
  await knex.schema.alterTable('lead_autopilots', (t) => { t.boolean('web_leads_all').notNullable().defaultTo(false); });
}
export async function down(knex) {
  await knex.schema.alterTable('lead_autopilots', (t) => { t.dropColumn('web_leads_all'); });
}
