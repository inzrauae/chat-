/**
 * Core schema. Every tenant-owned table carries `org_id` so that isolation is
 * enforced by a single, uniform rule (see src/http/tenant.js).
 * Money is stored as integer minor units (cents). JSON is stored as text so the
 * same schema runs on SQLite (development) and PostgreSQL (production).
 */
export async function up(knex) {
  const id = (t) => t.string('id', 36).primary();
  const ts = (t) => { t.string('created_at', 32).notNullable(); t.string('updated_at', 32); };
  const org = (t) => t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE').index();

  // ---------------- Identity ----------------
  await knex.schema.createTable('users', (t) => {
    id(t);
    t.string('email', 255).notNullable().unique();
    t.string('name', 200).notNullable();
    t.string('password_hash', 200);
    t.string('google_id', 100).unique();
    t.string('avatar_url', 500);
    t.string('email_verified_at', 32);
    t.string('platform_role', 30); // null | super_admin | admin | finance | support
    t.string('locale', 10).defaultTo('en');
    t.string('last_org_id', 36);
    t.string('last_login_at', 32);
    t.boolean('disabled').defaultTo(false);
    ts(t);
  });

  await knex.schema.createTable('auth_tokens', (t) => {
    id(t);
    t.string('user_id', 36).references('users.id').onDelete('CASCADE').index();
    t.string('type', 30).notNullable(); // verify_email | reset_password
    t.string('token_hash', 128).notNullable().unique();
    t.string('expires_at', 32).notNullable();
    t.string('used_at', 32);
    ts(t);
  });

  // ---------------- Plans ----------------
  await knex.schema.createTable('plans', (t) => {
    id(t);
    t.string('code', 50).notNullable().unique();
    t.string('name', 100).notNullable();
    t.text('description');
    t.boolean('is_public').defaultTo(true);      // listed on pricing page
    t.boolean('is_active').defaultTo(true);      // can be subscribed to
    t.boolean('is_internal').defaultTo(false);   // no payments, excluded from revenue
    t.boolean('is_free').defaultTo(false);
    t.boolean('contact_sales').defaultTo(false); // enterprise style
    t.string('pricing_model', 20).defaultTo('flat'); // flat (organisation-based) | per_agent
    t.integer('trial_days').defaultTo(0);
    t.integer('sort_order').defaultTo(0);
    t.text('features'); // JSON array of feature keys
    t.text('limits');   // JSON object limitKey -> number|null (null = unlimited)
    t.text('highlights'); // JSON array of marketing bullet points
    ts(t);
  });

  await knex.schema.createTable('plan_prices', (t) => {
    id(t);
    t.string('plan_id', 36).notNullable().references('plans.id').onDelete('CASCADE').index();
    t.string('currency', 3).notNullable();
    t.string('interval', 10).notNullable(); // month | year | lifetime
    t.integer('amount').notNullable();      // minor units; per agent when pricing_model = per_agent
    t.boolean('is_active').defaultTo(true);
    t.unique(['plan_id', 'currency', 'interval']);
    ts(t);
  });

  await knex.schema.createTable('addons', (t) => {
    id(t);
    t.string('code', 50).notNullable().unique();
    t.string('name', 100).notNullable();
    t.string('kind', 20).notNullable(); // recurring | one_time
    t.text('limit_increments'); // JSON { max_agents: 1 } per unit
    t.text('prices'); // JSON { USD: 1500, LKR: 450000 } per unit per month (recurring) or once
    t.boolean('is_active').defaultTo(true);
    ts(t);
  });

  // ---------------- Tenancy ----------------
  await knex.schema.createTable('organizations', (t) => {
    id(t);
    t.string('slug', 80).notNullable().unique();
    t.string('name', 200).notNullable();
    t.string('owner_user_id', 36).references('users.id');
    t.string('country', 2);
    t.string('industry', 80);
    t.string('company_size', 20);
    t.string('timezone', 64).defaultTo('UTC');
    t.string('language', 10).defaultTo('en');
    t.string('lifecycle_status', 40).notNullable().defaultTo('registered');
    t.boolean('is_internal').defaultTo(false);
    t.boolean('is_demo').defaultTo(false);
    t.boolean('is_agency').defaultTo(false);
    t.string('parent_org_id', 36).references('organizations.id').index(); // agency client workspaces
    t.text('reseller_settings'); // JSON, controlled by platform admin
    t.text('client_limits');     // JSON, limits an agency grants to a client workspace
    t.text('branding');          // JSON { logo_url, brand_name, primary_color, hide_powered_by }
    t.text('settings');          // JSON
    t.text('onboarding');        // JSON { step, completed: [] }
    t.text('billing_details');   // JSON { company, address, tax_id, email }
    t.boolean('trial_used').defaultTo(false);
    t.string('default_currency', 3).defaultTo('USD');
    t.string('scheduled_deletion_at', 32);
    t.string('deleted_at', 32);
    ts(t);
  });

  await knex.schema.createTable('departments', (t) => {
    id(t); org(t);
    t.string('name', 100).notNullable();
    t.text('description');
    ts(t);
  });

  await knex.schema.createTable('memberships', (t) => {
    id(t); org(t);
    t.string('user_id', 36).notNullable().references('users.id').onDelete('CASCADE').index();
    t.string('role', 20).notNullable(); // owner | admin | manager | agent
    t.string('department_id', 36).references('departments.id').onDelete('SET NULL');
    t.string('status', 20).defaultTo('active'); // active | disabled
    t.string('availability', 20).defaultTo('online'); // online | away | offline
    t.integer('max_concurrent_chats').defaultTo(5);
    t.unique(['org_id', 'user_id']);
    ts(t);
  });

  await knex.schema.createTable('invitations', (t) => {
    id(t); org(t);
    t.string('email', 255).notNullable();
    t.string('role', 20).notNullable();
    t.string('department_id', 36);
    t.string('token_hash', 128).notNullable().unique();
    t.string('invited_by', 36);
    t.string('expires_at', 32).notNullable();
    t.string('accepted_at', 32);
    t.string('revoked_at', 32);
    ts(t);
  });

  await knex.schema.createTable('businesses', (t) => {
    id(t); org(t);
    t.string('name', 200).notNullable();
    t.string('category', 80);
    t.text('branding'); // JSON
    ts(t);
  });

  await knex.schema.createTable('websites', (t) => {
    id(t); org(t);
    t.string('business_id', 36).notNullable().references('businesses.id').onDelete('CASCADE').index();
    t.string('department_id', 36).references('departments.id').onDelete('SET NULL'); // routing; null = whole team
    t.string('name', 200).notNullable();
    t.string('url', 500);
    t.string('platform', 40); // custom | wordpress | woocommerce | shopify | wix | other
    t.string('category', 80);
    t.string('widget_key', 40).notNullable().unique();
    t.text('widget_config'); // JSON
    t.text('allowed_origins'); // JSON array; empty = any
    t.string('installed_at', 32);
    t.string('last_seen_at', 32);
    t.boolean('is_active').defaultTo(true);
    ts(t);
  });

  await knex.schema.createTable('contacts', (t) => {
    id(t); org(t);
    t.string('website_id', 36).references('websites.id').onDelete('SET NULL').index();
    t.string('external_id', 200);
    t.string('email', 255);
    t.string('name', 200);
    t.string('phone', 50);
    t.text('attributes'); // JSON
    t.text('tags');       // JSON array
    t.text('notes');
    ts(t);
    t.index(['org_id', 'email']);
  });

  await knex.schema.createTable('visitors', (t) => {
    id(t); org(t);
    t.string('website_id', 36).notNullable().references('websites.id').onDelete('CASCADE').index();
    t.string('contact_id', 36).references('contacts.id').onDelete('SET NULL');
    t.string('token_hash', 128).notNullable().unique();
    t.string('name', 200);
    t.string('email', 255);
    t.string('ip', 64);
    t.string('country', 2);
    t.string('user_agent', 500);
    t.string('current_url', 1000);
    t.string('current_title', 300);
    t.string('referrer', 1000);
    t.integer('page_views').defaultTo(0);
    t.integer('visits').defaultTo(1);
    t.boolean('banned').defaultTo(false);
    t.string('last_seen_at', 32);
    ts(t);
  });

  await knex.schema.createTable('conversations', (t) => {
    id(t); org(t);
    t.string('website_id', 36).notNullable().references('websites.id').onDelete('CASCADE').index();
    t.string('visitor_id', 36).references('visitors.id').onDelete('SET NULL').index();
    t.string('contact_id', 36).references('contacts.id').onDelete('SET NULL');
    t.string('department_id', 36);
    t.string('assigned_user_id', 36).references('users.id').onDelete('SET NULL');
    t.string('status', 20).notNullable().defaultTo('open'); // open | pending | closed
    t.string('channel', 20).defaultTo('widget'); // widget | offline_form | whatsapp | email | api
    t.boolean('bot_active').defaultTo(false);
    t.string('subject', 300);
    t.integer('rating');
    t.text('tags');
    t.string('first_response_at', 32);
    t.string('last_message_at', 32);
    t.string('closed_at', 32);
    ts(t);
    t.index(['org_id', 'status', 'last_message_at']);
  });

  await knex.schema.createTable('messages', (t) => {
    id(t); org(t);
    t.string('conversation_id', 36).notNullable().references('conversations.id').onDelete('CASCADE').index();
    t.string('sender_type', 20).notNullable(); // visitor | agent | bot | system
    t.string('sender_id', 36);
    t.text('body');
    t.text('attachments'); // JSON
    t.boolean('is_internal_note').defaultTo(false);
    t.string('read_at', 32);
    ts(t);
    t.index(['org_id', 'created_at']);
  });

  await knex.schema.createTable('campaigns', (t) => {
    id(t); org(t);
    t.string('website_id', 36).references('websites.id').onDelete('CASCADE');
    t.string('name', 200).notNullable();
    t.text('trigger'); // JSON { type: time_on_page|url_match|returning, value }
    t.text('message').notNullable();
    t.boolean('is_active').defaultTo(true);
    t.integer('shown_count').defaultTo(0);
    t.integer('engaged_count').defaultTo(0);
    ts(t);
  });

  await knex.schema.createTable('automations', (t) => {
    id(t); org(t);
    t.string('website_id', 36).references('websites.id').onDelete('CASCADE');
    t.string('name', 200).notNullable();
    t.string('event', 50).notNullable(); // conversation.created | message.received
    t.text('conditions'); // JSON [{ field, op, value }]
    t.text('actions');    // JSON [{ type, value }]
    t.boolean('is_advanced').defaultTo(false);
    t.boolean('is_active').defaultTo(true);
    t.integer('run_count').defaultTo(0);
    ts(t);
  });

  await knex.schema.createTable('integrations', (t) => {
    id(t); org(t);
    t.string('website_id', 36).references('websites.id').onDelete('CASCADE');
    t.string('type', 40).notNullable(); // whatsapp | shopify | woocommerce | slack | zapier
    t.text('config');
    t.boolean('is_active').defaultTo(true);
    ts(t);
  });

  await knex.schema.createTable('canned_responses', (t) => {
    id(t); org(t);
    t.string('shortcut', 50).notNullable();
    t.text('body').notNullable();
    t.string('created_by', 36);
    ts(t);
  });

  await knex.schema.createTable('knowledge_articles', (t) => { // AI knowledge base (per org)
    id(t); org(t);
    t.string('website_id', 36).references('websites.id').onDelete('CASCADE');
    t.string('title', 300).notNullable();
    t.text('body').notNullable();
    ts(t);
  });

  await knex.schema.createTable('api_keys', (t) => {
    id(t); org(t);
    t.string('name', 100).notNullable();
    t.string('prefix', 20).notNullable();
    t.string('key_hash', 128).notNullable().unique();
    t.text('scopes');
    t.string('last_used_at', 32);
    t.string('revoked_at', 32);
    t.string('created_by', 36);
    ts(t);
  });

  await knex.schema.createTable('webhooks', (t) => {
    id(t); org(t);
    t.string('url', 1000).notNullable();
    t.text('events'); // JSON array
    t.string('secret', 100).notNullable();
    t.boolean('is_active').defaultTo(true);
    t.integer('failure_count').defaultTo(0);
    ts(t);
  });

  await knex.schema.createTable('custom_domains', (t) => {
    id(t); org(t);
    t.string('domain', 255).notNullable().unique();
    t.string('verification_token', 100).notNullable();
    t.string('verified_at', 32);
    ts(t);
  });

  // ---------------- Billing ----------------
  await knex.schema.createTable('coupons', (t) => {
    id(t);
    t.string('code', 50).notNullable().unique();
    t.integer('percent_off');
    t.integer('amount_off');
    t.string('currency', 3);
    t.string('duration', 20).defaultTo('once'); // once | repeating | forever
    t.integer('duration_months');
    t.integer('max_redemptions');
    t.integer('redeemed_count').defaultTo(0);
    t.text('plan_codes'); // JSON array; null = any
    t.string('valid_until', 32);
    t.string('affiliate_id', 36);
    t.boolean('is_active').defaultTo(true);
    ts(t);
  });

  await knex.schema.createTable('subscriptions', (t) => {
    id(t); org(t);
    t.string('plan_id', 36).notNullable().references('plans.id');
    t.boolean('is_current').defaultTo(true);
    t.string('status', 20).notNullable(); // trialing | active | past_due | grace | suspended | cancelled | expired | replaced
    t.string('currency', 3).defaultTo('USD');
    t.string('interval', 10).defaultTo('month');
    t.integer('quantity').defaultTo(1);      // agent seats for per-agent plans
    t.integer('unit_amount').defaultTo(0);   // minor units per interval (per seat if per_agent)
    t.integer('custom_amount');              // enterprise negotiated price per interval
    t.text('custom_limits');                 // JSON overrides (enterprise / internal)
    t.text('custom_features');               // JSON array of extra features
    t.text('addons');                        // JSON [{ code, quantity }]
    t.string('coupon_id', 36);
    t.integer('coupon_months_left');
    t.string('trial_ends_at', 32);
    t.string('current_period_start', 32);
    t.string('current_period_end', 32);
    t.boolean('cancel_at_period_end').defaultTo(false);
    t.string('scheduled_plan_id', 36);       // downgrade at period end
    t.string('scheduled_interval', 10);
    t.string('grace_ends_at', 32);
    t.string('cancelled_at', 32);
    t.string('provider', 20);
    t.string('provider_ref', 200);
    t.string('contract_ref', 200);           // enterprise contract identifier
    ts(t);
    t.index(['org_id', 'is_current']);
  });

  await knex.schema.createTable('subscription_events', (t) => {
    id(t); org(t);
    t.string('subscription_id', 36);
    t.string('type', 30).notNullable(); // trial_started|activated|upgraded|downgraded|renewed|cancelled|expired|converted
    t.string('plan_code', 50);
    t.integer('mrr_before_usd').defaultTo(0); // cents
    t.integer('mrr_after_usd').defaultTo(0);
    t.string('occurred_at', 32).notNullable().index();
    ts(t);
  });

  await knex.schema.createTable('invoices', (t) => {
    id(t); org(t);
    t.string('subscription_id', 36);
    t.string('number', 40).notNullable().unique();
    t.string('currency', 3).notNullable();
    t.integer('subtotal').notNullable();
    t.integer('discount').defaultTo(0);
    t.integer('credit').defaultTo(0);
    t.integer('total').notNullable();
    t.string('status', 20).notNullable(); // open | paid | void | uncollectible
    t.text('lines');  // JSON
    t.text('action'); // JSON: what happens when paid
    t.string('coupon_id', 36);
    t.string('due_at', 32);
    t.string('paid_at', 32);
    t.integer('reminders_sent').defaultTo(0);
    ts(t);
  });

  await knex.schema.createTable('payments', (t) => {
    id(t); org(t);
    t.string('invoice_id', 36).references('invoices.id');
    t.string('provider', 20).notNullable();
    t.string('provider_payment_id', 200).notNullable();
    t.integer('amount').notNullable();
    t.string('currency', 3).notNullable();
    t.integer('amount_usd').defaultTo(0); // normalised for reporting
    t.string('status', 20).notNullable(); // succeeded | failed | refunded | partially_refunded
    t.integer('refunded_amount').defaultTo(0);
    t.string('failure_reason', 500);
    t.unique(['provider', 'provider_payment_id']); // idempotency guarantee
    ts(t);
  });

  await knex.schema.createTable('payment_events', (t) => { // raw webhook log, dedup by event id
    id(t);
    t.string('provider', 20).notNullable();
    t.string('event_id', 200).notNullable();
    t.text('payload');
    t.string('result', 40);
    t.unique(['provider', 'event_id']);
    ts(t);
  });

  await knex.schema.createTable('usage_counters', (t) => {
    id(t); org(t);
    t.string('metric', 50).notNullable();
    t.string('period', 10).notNullable(); // YYYY-MM
    t.bigInteger('value').notNullable().defaultTo(0);
    t.unique(['org_id', 'metric', 'period']);
    ts(t);
  });

  await knex.schema.createTable('usage_alerts', (t) => {
    id(t); org(t);
    t.string('metric', 50).notNullable();
    t.string('period', 10).notNullable();
    t.integer('threshold').notNullable();
    t.unique(['org_id', 'metric', 'period', 'threshold']);
    ts(t);
  });

  await knex.schema.createTable('platform_expenses', (t) => {
    id(t);
    t.string('category', 30).notNullable(); // infrastructure | ai | whatsapp | email | other
    t.integer('amount').notNullable();
    t.string('currency', 3).notNullable();
    t.integer('amount_usd').notNullable();
    t.string('incurred_on', 10).notNullable();
    t.string('note', 500);
    ts(t);
  });

  await knex.schema.createTable('settings', (t) => {
    t.string('key', 100).primary();
    t.text('value');
    t.string('updated_at', 32);
  });

  // ---------------- Operations ----------------
  await knex.schema.createTable('notifications', (t) => {
    id(t);
    t.string('org_id', 36).index();
    t.string('user_id', 36).index();
    t.string('type', 60).notNullable();
    t.string('channel', 20).notNullable(); // email | in_app
    t.string('dedupe_key', 200).unique();
    t.text('payload');
    t.string('read_at', 32);
    t.string('sent_at', 32);
    ts(t);
  });

  await knex.schema.createTable('audit_logs', (t) => {
    id(t);
    t.string('org_id', 36).index();
    t.string('actor_user_id', 36);
    t.string('actor_type', 20).defaultTo('user'); // user | platform | system | api_key
    t.string('action', 100).notNullable();
    t.string('target_type', 50);
    t.string('target_id', 36);
    t.text('meta');
    t.string('ip', 64);
    t.string('created_at', 32).notNullable().index();
  });

  // ---------------- Affiliates ----------------
  await knex.schema.createTable('affiliates', (t) => {
    id(t);
    t.string('user_id', 36).notNullable().unique().references('users.id').onDelete('CASCADE');
    t.string('code', 40).notNullable().unique();
    t.string('status', 20).defaultTo('pending'); // pending | approved | rejected | suspended
    t.integer('commission_percent');   // null = platform default
    t.boolean('recurring');
    t.integer('recurring_months');
    t.string('website', 500);
    t.text('payout_details');
    t.text('application');
    ts(t);
  });

  await knex.schema.createTable('referrals', (t) => {
    id(t);
    t.string('affiliate_id', 36).notNullable().references('affiliates.id').onDelete('CASCADE').index();
    t.string('org_id', 36).notNullable().unique().references('organizations.id').onDelete('CASCADE');
    t.string('source', 20).notNullable(); // link | coupon
    t.string('ip', 64);
    t.boolean('flagged').defaultTo(false);
    t.string('flag_reason', 200);
    ts(t);
  });

  await knex.schema.createTable('commissions', (t) => {
    id(t);
    t.string('affiliate_id', 36).notNullable().references('affiliates.id').onDelete('CASCADE').index();
    t.string('referral_id', 36).notNullable();
    t.string('payment_id', 36).notNullable().unique();
    t.integer('amount_usd').notNullable();
    t.string('status', 20).defaultTo('pending'); // pending | approved | rejected | paid | reversed
    t.string('payout_id', 36);
    ts(t);
  });

  await knex.schema.createTable('payouts', (t) => {
    id(t);
    t.string('affiliate_id', 36).notNullable().references('affiliates.id').onDelete('CASCADE');
    t.integer('amount_usd').notNullable();
    t.string('status', 20).defaultTo('requested'); // requested | paid | rejected
    t.string('reference', 200);
    t.string('paid_at', 32);
    ts(t);
  });

  // ---------------- Subscriber support centre (separate from live chat) ----------------
  await knex.schema.createTable('support_tickets', (t) => {
    id(t); org(t);
    t.string('user_id', 36).notNullable();
    t.string('number', 20).notNullable().unique();
    t.string('category', 30).notNullable(); // billing | technical | account | feature_request | bug_report | other
    t.string('priority', 10).defaultTo('normal'); // low | normal | high | urgent
    t.string('subject', 300).notNullable();
    t.string('status', 20).defaultTo('open'); // open | in_progress | waiting_customer | resolved | closed
    t.string('assigned_admin_id', 36);
    ts(t);
  });

  await knex.schema.createTable('support_ticket_messages', (t) => {
    id(t);
    t.string('ticket_id', 36).notNullable().references('support_tickets.id').onDelete('CASCADE').index();
    t.string('author_user_id', 36).notNullable();
    t.boolean('is_staff').defaultTo(false);
    t.text('body').notNullable();
    t.text('attachments');
    ts(t);
  });

  await knex.schema.createTable('content_items', (t) => { // platform CMS: blog, help, faq, docs, announcements
    id(t);
    t.string('type', 20).notNullable();
    t.string('slug', 200).notNullable();
    t.string('title', 300).notNullable();
    t.text('excerpt');
    t.text('body');
    t.string('category', 80);
    t.boolean('is_published').defaultTo(true);
    t.string('published_at', 32);
    t.unique(['type', 'slug']);
    ts(t);
  });

  await knex.schema.createTable('status_components', (t) => {
    id(t);
    t.string('name', 100).notNullable();
    t.string('status', 30).defaultTo('operational'); // operational | degraded | partial_outage | major_outage | maintenance
    t.text('message');
    t.integer('sort_order').defaultTo(0);
    ts(t);
  });

  await knex.schema.createTable('leads', (t) => {
    id(t);
    t.string('kind', 20).defaultTo('sales'); // sales | partner
    t.string('name', 200);
    t.string('email', 255);
    t.string('company', 200);
    t.string('phone', 50);
    t.text('message');
    t.string('status', 20).defaultTo('new');
    ts(t);
  });
}

export async function down() {
  throw new Error('Irreversible migration');
}
