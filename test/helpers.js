/**
 * Shared test harness. Environment is set BEFORE any application module is loaded,
 * so every test file gets an isolated in-memory database with default plans seeded.
 * node --test runs each file in its own process, so state never leaks between files.
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret';
process.env.DB_CLIENT = 'sqlite';
process.env.PAYMENT_SANDBOX_ENABLED = 'true';
process.env.AI_PROVIDER = 'none';
process.env.PLATFORM_ADMIN_EMAIL = 'root@platform.test';
process.env.PLATFORM_ADMIN_PASSWORD = 'Root-password-123';
process.env.PLATFORM_ADMIN_NAME = 'Platform Root';
process.env.RUN_JOBS_IN_WEB = 'false';
process.env.PERSONAL_MODE ??= 'false'; // most suites test the full multi-tenant platform
process.env.OWNER_EMAIL ??= '';
process.env.OWNER_PASSWORD ??= '';
process.env.WEB_PUSH_PUBLIC_KEY = '';
process.env.WEB_PUSH_PRIVATE_KEY = '';

let ctx = null;
let seq = 0;

export async function setup() {
  if (ctx) return ctx;
  const dbm = await import('../src/db/index.js');
  dbm.initDb({ client: 'sqlite', filename: ':memory:' });
  await dbm.migrate();
  const { seedDefaults } = await import('../src/db/seed.js');
  await seedDefaults({ withDemo: false });
  const { createApp } = await import('../src/http/app.js');
  const supertest = (await import('supertest')).default;
  const auth = await import('../src/services/auth.js');
  const app = createApp();
  const request = supertest(app);
  ctx = {
    app, request, auth,
    get db() { return dbm.db; },
    clock: dbm.clock,
    billing: await import('../src/services/billing.js'),
    ent: await import('../src/services/entitlements.js'),
    orgs: await import('../src/services/orgs.js'),
    lifecycle: await import('../src/services/lifecycle.js'),
    metrics: await import('../src/services/metrics.js'),
    sandbox: await import('../src/services/payments/sandbox.js'),
  };
  return ctx;
}

/** Create a verified user with their own workspace. Returns { user, org, token, as(method, path) }. */
export async function newTenant(label = 'Tenant') {
  const c = await setup();
  seq += 1;
  const email = `${label.toLowerCase().replace(/\W+/g, '')}${seq}@example.test`;
  const { user, org } = await c.auth.register({ name: `${label} Owner`, email, password: 'Passw0rd-123', companyName: `${label} ${seq} Ltd` });
  await c.db('users').where({ id: user.id }).update({ email_verified_at: new Date().toISOString() });
  const fresh = await c.db('users').where({ id: user.id }).first();
  return withClient(c, fresh, org);
}

export async function newUser(label = 'User') {
  const c = await setup();
  seq += 1;
  const email = `${label.toLowerCase().replace(/\W+/g, '')}${seq}@example.test`;
  const { user } = await c.auth.register({ name: label, email, password: 'Passw0rd-123', companyName: `${label} ${seq}` });
  await c.db('users').where({ id: user.id }).update({ email_verified_at: new Date().toISOString() });
  return withClient(c, await c.db('users').where({ id: user.id }).first(), null);
}

export async function platformAdmin() {
  const c = await setup();
  const user = await c.db('users').where({ email: 'root@platform.test' }).first();
  return withClient(c, user, null);
}

function withClient(c, user, org) {
  const token = c.auth.issueToken(user);
  const as = (method, path) => c.request[method](path).set('Authorization', `Bearer ${token}`);
  const api = (method, path) => as(method, org ? `/api/orgs/${org.id}${path}` : path);
  return { user, org, token, as, api };
}

/** Deliver a signed sandbox payment webhook. */
export async function sandboxWebhook(event) {
  const c = await setup();
  const raw = JSON.stringify(event);
  return c.request.post('/api/webhooks/sandbox').set('content-type', 'text/plain').set('x-sandbox-signature', c.sandbox.sandboxSign(raw)).send(raw);
}

/** Pay an open invoice through the sandbox webhook (the same path a real provider uses). */
export async function payInvoice(invoiceId, eventId = `evt_${invoiceId}`) {
  const c = await setup();
  const inv = await c.db('invoices').where({ id: invoiceId }).first();
  return sandboxWebhook({ id: eventId, type: 'payment.succeeded', invoice_id: inv.id, payment_id: `pay_${eventId}`, amount: inv.total, currency: inv.currency });
}

/** Give an org a paid plan via checkout + sandbox payment. */
export async function subscribe(t, plan_code, extra = {}) {
  const r = await t.api('post', '/billing/checkout').send({ plan_code, interval: 'month', currency: 'USD', provider: 'sandbox', ...extra });
  if (r.status !== 200) throw new Error(`checkout failed ${r.status} ${JSON.stringify(r.body)}`);
  if (!r.body.applied) {
    const p = await payInvoice(r.body.invoice_id);
    if (p.status !== 200) throw new Error(`payment failed ${p.status} ${JSON.stringify(p.body)}`);
  }
  return r.body;
}

export async function addWebsite(t, name = 'Site', url = 'https://site.example') {
  const r = await t.api('post', '/websites').send({ name, url });
  return r;
}

/** Close the database pool so the test process can exit. */
export async function teardown() {
  if (ctx) await ctx.db.destroy();
}
