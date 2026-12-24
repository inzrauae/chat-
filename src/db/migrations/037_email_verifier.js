/** Email verifier: lists of addresses to check (pasted, a file, Lead finder or Contacts) and each address's answer. */
export async function up(knex) {
  await knex.schema.createTable('email_verify_lists', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().index();
    t.string('name', 200).notNullable();
    t.string('source', 20).notNullable();
    t.integer('total').notNullable().defaultTo(0);
    t.string('status', 16).notNullable(); // running | done
    t.string('created_by', 36);
    t.string('created_at', 32).notNullable();
    t.string('finished_at', 32);
  });
  await knex.schema.createTable('email_verify_items', (t) => {
    t.string('id', 36).primary();
    t.string('list_id', 36).notNullable();
    t.string('org_id', 36).notNullable();
    t.string('email', 254).notNullable();
    t.string('status', 16); // null while waiting; valid | invalid | risky | unknown
    t.string('reason', 300);
    t.string('checked_at', 32);
    t.unique(['list_id', 'email']);
    t.index(['list_id', 'status']);
  });
}
export async function down(knex) {
  await knex.schema.dropTableIfExists('email_verify_items');
  await knex.schema.dropTableIfExists('email_verify_lists');
}
