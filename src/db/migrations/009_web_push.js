export async function up(knex) {
  await knex.schema.alterTable('memberships', (t) => {
    t.text('notification_preferences'); // JSON { web_push: true, new_messages: true }
  });

  await knex.schema.createTable('push_subscriptions', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE').index();
    t.string('user_id', 36).notNullable().references('users.id').onDelete('CASCADE').index();
    t.string('endpoint', 1000).notNullable();
    t.string('p256dh', 500).notNullable();
    t.string('auth', 500).notNullable();
    t.string('user_agent', 500);
    t.string('last_used_at', 32);
    t.string('created_at', 32).notNullable();
    t.string('updated_at', 32);
    // No unique index on endpoint: too long for MySQL index limits; saveSubscription de-duplicates.
  });

  await knex.schema.createTable('push_delivery_logs', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE').index();
    t.string('user_id', 36).notNullable().references('users.id').onDelete('CASCADE').index();
    t.string('subscription_id', 36).references('push_subscriptions.id').onDelete('SET NULL').index();
    t.string('conversation_id', 36).references('conversations.id').onDelete('SET NULL');
    t.string('message_id', 36).references('messages.id').onDelete('SET NULL');
    t.string('status', 20).notNullable(); // sent | failed | expired
    t.integer('status_code');
    t.text('error');
    t.string('created_at', 32).notNullable();
  });
}

export async function down(knex) {
  await knex.schema.dropTableIfExists('push_delivery_logs');
  await knex.schema.dropTableIfExists('push_subscriptions');
  await knex.schema.alterTable('memberships', (t) => {
    t.dropColumn('notification_preferences');
  });
}
