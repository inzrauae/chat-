import { db, toJson, now } from './index.js';
import { uuid, hashPassword } from '../lib/crypto.js';
import { SEED_PLANS, SEED_ADDONS } from '../services/catalog.js';
import { config } from '../config.js';
import { getSetting, setSetting } from '../lib/settings.js';

/**
 * Idempotent seed. Creates *editable* defaults only when missing — it never overwrites
 * changes made in the Super Admin. Customer organisations are never seeded; the platform
 * owner's own businesses are created through the product like any other customer.
 */
export async function seedDefaults({ withDemo = config.seedDemo } = {}) {
  for (const p of SEED_PLANS) {
    if (await db('plans').where({ code: p.code }).first()) continue;
    const id = uuid();
    await db('plans').insert({ id, code: p.code, name: p.name, description: p.description, is_public: p.is_public ?? true, is_active: true, is_internal: !!p.is_internal,
      is_free: !!p.is_free, contact_sales: !!p.contact_sales, pricing_model: 'flat', trial_days: p.trial_days || 0, sort_order: p.sort_order,
      features: toJson(p.features), limits: toJson(p.limits), highlights: toJson(p.highlights), created_at: now() });
    for (const [cur, monthly] of Object.entries(p.prices || {})) {
      await db('plan_prices').insert({ id: uuid(), plan_id: id, currency: cur, interval: 'month', amount: monthly, created_at: now() });
      await db('plan_prices').insert({ id: uuid(), plan_id: id, currency: cur, interval: 'year', amount: monthly * 10, created_at: now() });
    }
  }
  for (const a of SEED_ADDONS) {
    if (await db('addons').where({ code: a.code }).first()) continue;
    await db('addons').insert({ id: uuid(), code: a.code, name: a.name, kind: a.kind, limit_increments: toJson(a.limit_increments), prices: toJson(a.prices), created_at: now() });
  }

  if (!(await db('status_components').first())) {
    let i = 0;
    for (const name of ['Chat widget', 'Agent dashboard', 'Real-time messaging', 'REST API & webhooks', 'Billing', 'Email notifications']) {
      await db('status_components').insert({ id: uuid(), name, status: 'operational', sort_order: i++, created_at: now() });
    }
  }

  if (!(await db('content_items').first())) {
    for (const c of SEED_CONTENT) await db('content_items').insert({ id: uuid(), ...c, is_published: true, published_at: now(), created_at: now() });
  }

  if (config.personalMode) await seedPersonalOwner();
  // First platform super admin comes from the environment — never hardcoded.
  else if (config.platformAdmin.email && config.platformAdmin.password) {
    const email = config.platformAdmin.email.toLowerCase();
    const u = await db('users').where({ email }).first();
    if (!u) await db('users').insert({ id: uuid(), email, name: config.platformAdmin.name, password_hash: await hashPassword(config.platformAdmin.password), email_verified_at: now(), platform_role: 'super_admin', created_at: now() });
    else if (!u.platform_role) await db('users').where({ id: u.id }).update({ platform_role: 'super_admin' });
  }

  if (withDemo && !(await getSetting('demo_widget_key'))) await seedDemo();
}

/**
 * Personal mode: make sure the owner account exists and owns one private workspace on the
 * Internal plan (every feature, no payments). Safe to run on every start.
 */
async function seedPersonalOwner() {
  const { email: rawEmail, password, name, workspace } = config.owner;
  if (!rawEmail || !password) { console.warn('[personal] Set OWNER_EMAIL and OWNER_PASSWORD in .env to create your login.'); return; }
  const email = rawEmail.toLowerCase();
  let user = await db('users').where({ email }).first();
  if (!user) {
    await db('users').insert({ id: uuid(), email, name, password_hash: await hashPassword(password), email_verified_at: now(), created_at: now() });
    user = await db('users').where({ email }).first();
    console.log(`[personal] Created owner login ${email}`);
  }
  // The owner works in the chat dashboard, not the platform admin panel.
  if (user.platform_role || !user.email_verified_at || user.disabled) {
    await db('users').where({ id: user.id }).update({ platform_role: null, email_verified_at: user.email_verified_at || now(), disabled: false });
  }
  const owned = await db('organizations').where({ owner_user_id: user.id }).where((q) => q.whereNull('is_demo').orWhere('is_demo', false)).first();
  if (owned) return;
  const { createOrganization } = await import('../services/orgs.js');
  const { adminAssignPlan } = await import('../services/billing.js');
  const org = await createOrganization({ ...user, email_verified_at: user.email_verified_at || now() }, { name: workspace }, { isInternal: true });
  await adminAssignPlan(org.id, { plan_code: 'internal' }, { id: user.id, platform_role: 'super_admin' });
  await db('organizations').where({ id: org.id }).update({ onboarding: toJson({ step: 3, completed: ['registration', 'organization', 'subscription'] }) });
  console.log(`[personal] Created workspace "${workspace}" for ${email}`);
}

/** Demonstration workspace powering the public "live demo". Flagged is_demo → excluded from revenue. */
async function seedDemo() {
  const userId = uuid(); const orgId = uuid(); const bizId = uuid(); const siteId = uuid();
  const key = `wk_demo${uuid().replace(/-/g, '').slice(0, 20)}`;
  await db('users').insert({ id: userId, email: `demo-owner+${orgId.slice(0, 8)}@example.invalid`, name: 'Demo Team', email_verified_at: now(), disabled: true, created_at: now() });
  await db('organizations').insert({ id: orgId, slug: `demo-${orgId.slice(0, 6)}`, name: 'Live demo', owner_user_id: userId, lifecycle_status: 'subscription_active', is_demo: true,
    onboarding: toJson({ step: 10, completed: [] }), branding: toJson({}), settings: toJson({}), created_at: now() });
  await db('memberships').insert({ id: uuid(), org_id: orgId, user_id: userId, role: 'owner', created_at: now() });
  await db('businesses').insert({ id: bizId, org_id: orgId, name: 'Demo Store', created_at: now() });
  await db('websites').insert({ id: siteId, org_id: orgId, business_id: bizId, name: 'Demo website', url: config.appUrl, platform: 'custom', widget_key: key,
    widget_config: toJson({ welcome_message: 'Hi! 👋 I am the demo assistant. Ask me about pricing, installation or WordPress.', title: 'Live demo', agent_name: 'Demo assistant' }), allowed_origins: toJson([]), created_at: now() });
  const plan = await db('plans').where({ code: 'business' }).first();
  await db('subscriptions').insert({ id: uuid(), org_id: orgId, plan_id: plan.id, status: 'active', currency: 'USD', interval: 'month', unit_amount: 0, provider: 'manual',
    custom_limits: toJson({ monthly_conversations: null, monthly_ai_conversations: null }), current_period_start: now(), current_period_end: null, is_current: true, created_at: now() });
  for (const [title, body] of [
    ['Pricing and plans', 'We have a Free plan for one website and one agent. Paid plans (Essential, Professional, Business) add more agents, websites, campaigns, automation and AI. Every paid plan has a 14-day free trial. See the Pricing page for current prices in USD and LKR.'],
    ['How to install the widget', 'After signing up, add your website, then copy the JavaScript snippet from Websites → Install and paste it before the closing body tag. You can also use WordPress, Shopify or Google Tag Manager.'],
    ['WordPress installation', 'On WordPress, paste the snippet in your theme footer or use a header and footer plugin. WooCommerce stores work the same way.'],
    ['Talk to a human', 'You can reach our team any time — just ask for a person and an agent will join the chat when available.'],
  ]) await db('knowledge_articles').insert({ id: uuid(), org_id: orgId, title, body, created_at: now() });
  await setSetting('demo_widget_key', key);
}

const SEED_CONTENT = [
  { type: 'blog', slug: 'live-chat-response-time', category: 'Customer service', title: 'Why first response time is the metric that matters', excerpt: 'Customers who get an answer in under a minute are far more likely to buy. Here is how to get there.',
    body: 'Live chat works because it is immediate. The moment a visitor has to wait, the advantage disappears.\n\n## Measure it\n\nYour Analytics page shows average first response time per day and per agent.\n\n## Improve it\n\n- Use canned responses for common questions\n- Turn on the AI chatbot for out-of-hours questions\n- Route each website to the right department' },
  { type: 'blog', slug: 'proactive-chat-campaigns', category: 'Sales', title: 'Five proactive chat campaigns that convert', excerpt: 'Reach out at the right moment — without being pushy.',
    body: 'Proactive campaigns start the conversation for you.\n\n- Pricing page: after 30 seconds, offer help choosing a plan\n- Checkout: offer help with delivery questions\n- Returning visitors: welcome them back\n- Long reads: offer a related guide\n- High page-view visitors: invite them to a demo' },
  { type: 'help', slug: 'install-the-widget', category: 'Getting started', title: 'Install the chat widget', body: 'Open Websites, choose your site and click Install. Copy the snippet and paste it before the closing </body> tag. Click Verify installation once your site is live.' },
  { type: 'help', slug: 'invite-your-team', category: 'Getting started', title: 'Invite your team', body: 'Go to Team → Invite. Choose a role: Admin (full access), Manager (supervise and report) or Agent (chat). The number of team members depends on your plan.' },
  { type: 'help', slug: 'multiple-businesses', category: 'Workspaces', title: 'Manage multiple businesses and websites', body: 'A workspace can contain several businesses, each with its own websites and widget branding. Your team answers all of them from one shared inbox. Use departments to route each website to the right people.' },
  { type: 'help', slug: 'billing-upgrades', category: 'Billing', title: 'Upgrading, downgrading and cancelling', body: 'Upgrades are applied immediately after payment, with credit for unused time on your current plan. Downgrades take effect at the end of your billing period — your data is never deleted, but you will not be able to add more resources than the new plan allows. You can cancel any time from Billing.' },
  { type: 'help', slug: 'payment-methods', category: 'Billing', title: 'Payment methods and currencies', body: 'We accept payments in USD and LKR. Sri Lankan customers can pay with PayHere (cards, eZ Cash, mCash and bank transfer). International cards are accepted where available.' },
  { type: 'faq', slug: 'is-there-a-free-plan', title: 'Is there a free plan?', body: 'Yes. The Free plan includes 1 website, 1 agent and 100 conversations per month, forever.' },
  { type: 'faq', slug: 'do-i-need-a-card-for-trial', title: 'Do I need a card to start a trial?', body: 'No. Start a 14-day trial of any paid plan without a card. At the end of the trial you move to the Free plan unless you subscribe.' },
  { type: 'faq', slug: 'is-my-data-safe', title: 'Is my data safe?', body: 'Every workspace is isolated. Other customers can never see your conversations, contacts or settings. You can export or delete your data at any time.' },
  { type: 'doc', slug: 'installation', category: 'Installation', title: 'Installation guide', body: 'Add the snippet from your dashboard before </body>:\n\n<script async src="https://YOUR-DOMAIN/widget.js" data-key="YOUR_WIDGET_KEY"></script>\n\n## WordPress\n\nPaste into your theme footer or use a header/footer plugin.\n\n## Shopify\n\nOnline Store → Themes → Edit code → layout/theme.liquid, paste above </body>.\n\n## Google Tag Manager\n\nCreate a Custom HTML tag with the snippet and trigger it on All Pages.' },
  { type: 'doc', slug: 'javascript-api', category: 'Developers', title: 'Widget JavaScript API', body: 'The widget exposes window.ApplanticsChat once loaded.\n\n- ApplanticsChat.open() / close() / toggle()\n- ApplanticsChat.identify({ name, email, phone, external_id, attributes })\n- ApplanticsChat.send(text)\n- ApplanticsChat.on("message", fn)\n\nIdentify logged-in customers to link chats to CRM contacts automatically.' },
  { type: 'doc', slug: 'rest-api', category: 'Developers', title: 'REST API', body: 'Create an API key in Settings → API keys and send it as the X-API-Key header.\n\n- GET /api/v1/websites\n- GET /api/v1/conversations?status=open\n- GET /api/v1/conversations/{id}/messages\n- POST /api/v1/conversations/{id}/messages {"body": "..."}\n- GET /api/v1/contacts\n- POST /api/v1/contacts {"email": "...", "name": "..."}\n\nRequests are rate limited per workspace and count towards your monthly API quota.' },
  { type: 'doc', slug: 'webhooks', category: 'Developers', title: 'Webhooks', body: 'Add an endpoint in Settings → Webhooks. Events: conversation.created, conversation.closed, message.created, contact.created.\n\nEach request has an X-Applantics-Signature header: t=TIMESTAMP,v1=HMAC_SHA256(secret, TIMESTAMP + "." + body). Verify it before trusting the payload.' },
  { type: 'integration', slug: 'wordpress', title: 'WordPress', body: 'Paste the snippet from Websites → Install into your theme footer, or use the small plugin code shown in the dashboard.' },
  { type: 'integration', slug: 'shopify', title: 'Shopify', body: 'In Online Store → Themes → Edit code, open layout/theme.liquid and paste the snippet above </body>.' },
  { type: 'announcement', slug: 'welcome', title: 'Welcome to the new platform', body: 'Live chat, AI chatbot, campaigns and automation are now available for all workspaces.' },
];
