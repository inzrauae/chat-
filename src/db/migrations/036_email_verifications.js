/**
 * Email verification results (src/lib/emailverify.js), shared by every workspace: valid | invalid | risky | unknown, why,
 * how many checks came back "unknown" in a row, and when it was last checked. Lead autopilot sends only to "valid".
 * found_leads.verify_after: when a business whose addresses got no answer yet is checked again.
 */
export async function up(knex) {
  await knex.schema.createTable('email_verifications', (t) => {
    t.string('email', 254).primary();
    t.string('status', 16).notNullable();
    t.string('reason', 300);
    t.integer('tries').notNullable().defaultTo(0);
    t.string('checked_at', 32).notNullable();
  });
  // A business whose addresses could not be verified yet is looked at again after this time (Lead autopilot).
  await knex.schema.alterTable('found_leads', (t) => { t.string('verify_after', 32); });
}
export async function down(knex) {
  await knex.schema.alterTable('found_leads', (t) => { t.dropColumn('verify_after'); });
  await knex.schema.dropTableIfExists('email_verifications');
}
