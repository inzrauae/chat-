/** Quotations, invoices and bills that the ERP sent into a chat. send_id is chosen by the ERP, so a repeated request never sends twice. */
export async function up(knex) {
  await knex.schema.createTable('erp_documents', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().index();
    t.string('send_id', 100).notNullable();
    t.string('conversation_id', 36).notNullable().index();
    t.string('user_id', 36).notNullable();
    t.string('kind', 20).notNullable();
    t.string('number', 100).notNullable();
    t.decimal('amount', 14, 2);
    t.decimal('paid', 14, 2);
    t.string('message_id', 36);
    t.string('created_at', 30).notNullable();
    t.unique(['org_id', 'send_id']);
  });
}
export async function down(knex) { await knex.schema.dropTable('erp_documents'); }
