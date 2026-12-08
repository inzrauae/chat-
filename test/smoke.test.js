import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { teardown, setup, newTenant, platformAdmin, subscribe, addWebsite } from './helpers.js';

let c;
before(async () => { c = await setup(); });
after(teardown);

test('portal pages render and the marketing website is not exposed', async () => {
  for (const path of ['/privacy', '/terms', '/signup', '/login', '/forgot-password']) {
    const r = await c.request.get(path);
    assert.equal(r.status, 200, `${path} → ${r.status}`);
    assert.match(r.text, /<html/i, path);
    assert.doesNotMatch(r.text, /href="\/pricing"/, `${path} has no marketing links`);
  }
  for (const path of ['/features', '/pricing', '/demo', '/blog', '/help', '/docs', '/status', '/contact', '/this-does-not-exist']) {
    const r = await c.request.get(path);
    assert.equal(r.status, 302, `${path} → ${r.status}`);
    assert.equal(r.headers.location, '/login', path);
  }
  const plans = await c.request.get('/api/public/plans');
  const codes = plans.body.plans.map((p) => p.code);
  assert.ok(codes.includes('free') && codes.includes('business'));
  assert.ok(!codes.includes('internal'), 'internal plan is never public');
  assert.equal((await c.request.get('/widget.js')).status, 200);
});

test('registration → onboarding → login flow over HTTP', async () => {
  const reg = await c.request.post('/api/auth/register').send({ name: 'New Person', email: 'new.person@example.test', password: 'Passw0rd-123', company_name: 'NewCo' });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const org = await c.db('organizations').where({ id: reg.body.org.id }).first();
  assert.equal(org.lifecycle_status, 'email_verification_pending');
  // Verify via the token emailed to the user.
  const tok = await c.db('auth_tokens').where({ type: 'verify_email' }).orderBy('created_at', 'desc').first();
  assert.ok(tok, 'verification token issued');
  const dup = await c.request.post('/api/auth/register').send({ name: 'X', email: 'new.person@example.test', password: 'Passw0rd-123' });
  assert.equal(dup.status, 409);
  const login = await c.request.post('/api/auth/login').send({ email: 'new.person@example.test', password: 'Passw0rd-123' });
  assert.equal(login.status, 200);
  const bad = await c.request.post('/api/auth/login').send({ email: 'new.person@example.test', password: 'wrong-password' });
  assert.equal(bad.status, 401);
  const me = await c.request.get('/api/auth/me').set('Authorization', `Bearer ${login.body.token}`);
  assert.equal(me.body.organizations[0].id, reg.body.org.id);
  // Purchases require a verified email.
  const co = await c.request.post(`/api/orgs/${org.id}/billing/checkout`).set('Authorization', `Bearer ${login.body.token}`).send({ plan_code: 'essential' });
  assert.equal(co.status, 403);
});

test('Applantics entry routes go directly to login or the dashboard', async () => {
  const root = await c.request.get('/');
  assert.equal(root.status, 302);
  assert.equal(root.headers.location, '/login');

  const app = await c.request.get('/app');
  assert.equal(app.status, 302);
  assert.equal(app.headers.location, '/login?next=/app');

  const login = await c.request.get('/login');
  assert.equal(login.status, 200);

  const t = await newTenant('Entry');
  const authenticatedRoot = await t.as('get', '/');
  assert.equal(authenticatedRoot.status, 302);
  assert.equal(authenticatedRoot.headers.location, '/app');

  const authenticatedLogin = await t.as('get', '/login');
  assert.equal(authenticatedLogin.status, 302);
  assert.equal(authenticatedLogin.headers.location, '/app');

  const authenticatedApp = await t.as('get', '/app');
  assert.equal(authenticatedApp.status, 200);
});

test('browser push routes require an authenticated workspace and protect configuration', async () => {
  const t = await newTenant('Push');
  const config = await t.as('get', '/api/orgs/' + t.org.id + '/push/config');
  assert.equal(config.status, 200);
  assert.equal(config.body.enabled, false);
  assert.equal(config.body.publicKey, null);

  const prefs = await t.as('patch', '/api/orgs/' + t.org.id + '/push/preferences').send({ web_push: true, new_messages: true });
  assert.equal(prefs.status, 200);
  assert.equal(prefs.body.preferences.web_push, true);

  const unauthenticated = await c.request.post(`/api/orgs/${t.org.id}/push/subscriptions`).send({
    endpoint: 'https://push.example.test/device',
    keys: { p256dh: 'test-key', auth: 'test-auth' },
  });
  assert.notEqual(unauthenticated.status, 201);
});

test('dashboard endpoints respond for a paying workspace', async () => {
  const t = await newTenant('Dash');
  await subscribe(t, 'business');
  await addWebsite(t, 'Main');
  for (const path of ['', '/usage', '/businesses', '/websites', '/departments', '/team', '/conversations', '/visitors', '/contacts', '/campaigns', '/automations', '/canned-responses', '/knowledge', '/integrations', '/webhooks', '/api-keys', '/domains', '/analytics', '/overview', '/billing', '/support/tickets', '/notifications', '/audit-logs', '/export']) {
    const r = await t.api('get', path);
    assert.equal(r.status, 200, `${path} → ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  }
  const ticket = await t.api('post', '/support/tickets').send({ subject: 'Billing question', category: 'billing', body: 'How do I get an invoice?' });
  assert.equal(ticket.status, 201, JSON.stringify(ticket.body));

  // Public REST API with an API key.
  const key = await t.api('post', '/api-keys').send({ name: 'CI' });
  assert.equal(key.status, 201, JSON.stringify(key.body));
  const v1 = await c.request.get('/api/v1/conversations').set('Authorization', `Bearer ${key.body.key}`);
  assert.equal(v1.status, 200, JSON.stringify(v1.body));
  assert.equal((await c.request.get('/api/v1/conversations').set('Authorization', 'Bearer alk_bogus')).status, 401);
});

test('platform admin endpoints respond', async () => {
  const root = await platformAdmin();
  for (const path of ['/me', '/metrics?granularity=day', '/metrics?granularity=week', '/metrics?granularity=month', '/metrics?granularity=year', '/organizations', '/plans', '/addons', '/coupons', '/payments', '/invoices', '/expenses', '/resources', '/servers', '/settings', '/users', '/audit-logs', '/tickets', '/content', '/status-components', '/leads', '/affiliates', '/commissions', '/payouts']) {
    const r = await root.as('get', `/api/admin${path}`);
    assert.equal(r.status, 200, `${path} → ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  }
  const m = (await root.as('get', '/api/admin/metrics?granularity=month')).body;
  for (const k of ['mrr_usd', 'arr_usd', 'total_revenue_usd', 'series', 'revenue_by_plan', 'customer_churn_pct', 'ltv_usd', 'gross_margin_pct']) assert.ok(k in m, `metrics.${k}`);
  // Admin page is only served to platform staff.
  const t = await newTenant('NotStaff');
  const page = await t.as('get', '/admin');
  assert.notEqual(page.status, 200);
});
