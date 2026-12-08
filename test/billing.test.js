import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { teardown, setup, newTenant, platformAdmin, addWebsite, subscribe, payInvoice, sandboxWebhook } from './helpers.js';

let c;
before(async () => { c = await setup(); });
after(teardown);

// Scenario 3 — subscription limits are enforced, with an upgrade path in the error.
test('free plan limits are enforced with upgrade guidance', async () => {
  const t = await newTenant('Limits');
  assert.equal((await addWebsite(t, 'first')).status, 201);
  const second = await addWebsite(t, 'second');
  assert.equal(second.status, 402);
  assert.equal(second.body.error.code, 'limit_reached');
  assert.equal(second.body.error.details.limit_key, 'max_websites');
  assert.match(second.body.error.details.upgrade_url, /billing/);

  // Free = 1 agent (the owner) → inviting anyone is blocked.
  const inv = await t.api('post', '/invitations').send({ email: 'x@example.test', role: 'agent' });
  assert.equal(inv.status, 402);

  // Monthly conversation quota (100 on free) — simulate usage at the limit.
  const site = (await t.api('get', '/websites')).body.websites[0];
  const { period } = await import('../src/lib/clock.js');
  await c.db('usage_counters').insert({ id: 'uc-limits', org_id: t.org.id, metric: 'conversations', period: period(), value: 100, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  const sess = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({});
  const m = await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', sess.body.visitor_token).send({ body: 'over quota' });
  assert.equal(m.status, 402);
  assert.equal(m.body.error.code, 'limit_reached');

  // Warnings at 75/90/100% are recorded once.
  const alerts = await c.db('usage_alerts').where({ org_id: t.org.id });
  assert.ok(alerts.length >= 1);
});

test('features unavailable on a plan are refused', async () => {
  const t = await newTenant('Features');
  const r = await t.api('post', '/webhooks').send({ url: 'https://hooks.example/x', events: ['conversation.created'] });
  assert.equal(r.status, 402);
  assert.equal(r.body.error.code, 'feature_unavailable');
});

// Scenario 7 — upgrading immediately unlocks features and limits.
test('upgrade unlocks features and raises limits immediately', async () => {
  const t = await newTenant('Upgrader');
  await addWebsite(t, 'one');
  assert.equal((await addWebsite(t, 'two')).status, 402);

  const q = await t.api('post', '/billing/quote').send({ plan_code: 'professional', interval: 'month', currency: 'USD' });
  assert.equal(q.status, 200);
  assert.equal(q.body.total, 4900);
  await subscribe(t, 'professional');

  const org = (await t.api('get', '')).body;
  assert.equal(org.entitlements.plan.code, 'professional');
  assert.equal((await addWebsite(t, 'two')).status, 201);
  const hook = await t.api('post', '/webhooks').send({ url: 'https://hooks.example/x', events: ['conversation.created'] });
  assert.equal(hook.status, 201, JSON.stringify(hook.body));

  // Mid-cycle upgrade to Business gets credit for unused Professional time.
  const q2 = await t.api('post', '/billing/quote').send({ plan_code: 'business', interval: 'month', currency: 'USD' });
  assert.equal(q2.body.kind, 'upgrade');
  assert.ok(q2.body.credit > 0 && q2.body.total < 14900);
  await subscribe(t, 'business');
  assert.equal((await t.api('get', '')).body.entitlements.plan.code, 'business');
  const ev = await c.db('subscription_events').where({ org_id: t.org.id }).orderBy('occurred_at');
  assert.ok(ev.some((e) => e.type === 'upgraded'));
});

// Scenario 8 — downgrading keeps existing data, blocks new creation above the limit.
test('downgrade preserves existing data and blocks new items above the new limit', async () => {
  const t = await newTenant('Downgrader');
  await subscribe(t, 'business');
  for (const n of ['w1', 'w2', 'w3']) assert.equal((await addWebsite(t, n)).status, 201);

  const r = await t.api('post', '/billing/checkout').send({ plan_code: 'free' });
  assert.equal(r.status, 200);
  assert.equal(r.body.applied, true);
  assert.ok(r.body.effective_at, 'downgrade of a paid plan is scheduled for period end');
  assert.equal((await t.api('get', '')).body.entitlements.plan.code, 'business');

  // Renewal date arrives → downgrade applied by the lifecycle job.
  c.clock.advance(32 * 86400000);
  try {
    await c.lifecycle.runLifecycleJobs();
  } finally { c.clock.reset(); }
  const ent = (await t.api('get', '')).body.entitlements;
  assert.equal(ent.plan.code, 'free');

  const sites = (await t.api('get', '/websites')).body.websites;
  assert.equal(sites.length, 3, 'all websites still exist');
  const blocked = await addWebsite(t, 'w4');
  assert.equal(blocked.status, 402);
  // Existing data remains readable and editable.
  assert.equal((await t.api('patch', `/websites/${sites[0].id}`).send({ name: 'renamed' })).status, 200);
});

// Scenario 4 — duplicate payment webhooks never double-apply.
test('payment webhooks are idempotent', async () => {
  const t = await newTenant('Webhooks');
  const out = await t.api('post', '/billing/checkout').send({ plan_code: 'essential', interval: 'month', currency: 'USD', provider: 'sandbox' });
  assert.equal(out.status, 200);
  assert.equal(out.body.applied, false);
  const invoiceId = out.body.invoice_id;

  const first = await payInvoice(invoiceId, 'evt_dup_1');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.results, ['applied']);
  // Same event redelivered.
  const again = await payInvoice(invoiceId, 'evt_dup_1');
  assert.deepEqual(again.body.results, ['duplicate_event']);
  // Different event id, same provider payment id.
  const inv = await c.db('invoices').where({ id: invoiceId }).first();
  const samePay = await sandboxWebhook({ id: 'evt_dup_2', type: 'payment.succeeded', invoice_id: invoiceId, payment_id: 'pay_evt_dup_1', amount: inv.total, currency: inv.currency });
  assert.deepEqual(samePay.body.results, ['duplicate_payment']);
  // New payment for an already-paid invoice.
  const paid = await sandboxWebhook({ id: 'evt_dup_3', type: 'payment.succeeded', invoice_id: invoiceId, payment_id: 'pay_other', amount: inv.total, currency: inv.currency });
  assert.deepEqual(paid.body.results, ['invoice_not_open']);

  assert.equal((await c.db('payments').where({ org_id: t.org.id })).length, 1);
  const subs = await c.db('subscriptions').where({ org_id: t.org.id, status: 'active', is_current: true });
  assert.equal(subs.length, 1);
  const evts = await c.db('subscription_events').where({ org_id: t.org.id }).whereIn('type', ['activated', 'new', 'upgraded']);
  assert.equal(evts.length, 1);

  // Forged signature is rejected.
  const forged = await c.request.post('/api/webhooks/sandbox').set('content-type', 'text/plain').set('x-sandbox-signature', 'bad').send(JSON.stringify({ id: 'x', type: 'payment.succeeded', invoice_id: invoiceId }));
  assert.equal(forged.status, 400);

  // Underpayment is not applied.
  const out2 = await t.api('post', '/billing/addons').send({ code: 'extra_agent', quantity: 1, provider: 'sandbox' });
  assert.equal(out2.status, 200, JSON.stringify(out2.body));
  const inv2 = await c.db('invoices').where({ org_id: t.org.id, status: 'open' }).first();
  const under = await sandboxWebhook({ id: 'evt_under', type: 'payment.succeeded', invoice_id: inv2.id, payment_id: 'pay_under', amount: 1, currency: inv2.currency });
  assert.deepEqual(under.body.results, ['amount_mismatch']);
});

// Scenario 9 — internal subscriptions never count as revenue; only super admins can assign them.
test('internal subscriptions generate no revenue and need a super admin', async () => {
  const root = await platformAdmin();
  const internal = await newTenant('Ourco');
  const paying = await newTenant('Customer');

  // Customers can never buy the internal plan.
  const buy = await internal.api('post', '/billing/checkout').send({ plan_code: 'internal' });
  assert.equal(buy.status, 403);

  // A non-super platform admin cannot assign it.
  const staff = await newTenant('Staffer');
  await c.db('users').where({ id: staff.user.id }).update({ platform_role: 'admin' });
  const denied = await staff.as('post', `/api/admin/organizations/${internal.org.id}/subscription`).send({ plan_code: 'internal' });
  assert.equal(denied.status, 403);
  const denied2 = await staff.as('patch', `/api/admin/organizations/${internal.org.id}`).send({ is_internal: true });
  assert.equal(denied2.status, 403);
  // Customers cannot reach the admin API at all.
  assert.equal((await paying.as('get', '/api/admin/metrics')).status, 403);

  const ok = await root.as('post', `/api/admin/organizations/${internal.org.id}/subscription`).send({ plan_code: 'internal', custom_limits: { max_websites: 5 } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const org = await c.db('organizations').where({ id: internal.org.id }).first();
  assert.ok(org.is_internal);

  // Internal org has the internal plan features and the custom limit.
  const ent = (await internal.api('get', '')).body.entitlements;
  assert.equal(ent.plan.code, 'internal');
  assert.equal(ent.limits.max_websites, 5);
  for (let i = 0; i < 5; i++) assert.equal((await addWebsite(internal, `brand ${i}`)).status, 201);
  assert.equal((await addWebsite(internal, 'brand 6')).status, 402);

  const before = (await root.as('get', '/api/admin/metrics?granularity=month')).body;

  // Even a manual invoice paid on the internal org must not count.
  const inv = await root.as('post', `/api/admin/organizations/${internal.org.id}/invoices`).send({ description: 'Internal recharge', amount: 50000, currency: 'USD' });
  assert.ok([200, 201].includes(inv.status), JSON.stringify(inv.body));
  await payInvoice(inv.body.invoice?.id || inv.body.id);
  // A genuine customer pays for Essential.
  await subscribe(paying, 'essential');

  const after = (await root.as('get', '/api/admin/metrics?granularity=month')).body;
  assert.equal(after.mrr_usd - before.mrr_usd, 1900, 'only the paying customer adds MRR');
  assert.equal(after.total_revenue_usd - before.total_revenue_usd, 1900, 'internal payments excluded from revenue');
  assert.ok(!after.revenue_by_plan.some((p) => p.plan === 'internal' || p.plan === 'Internal'));

  // Lifecycle jobs never invoice internal subscriptions.
  c.clock.advance(40 * 86400000);
  try { await c.lifecycle.runLifecycleJobs(); } finally { c.clock.reset(); }
  const renewals = await c.db('invoices').where({ org_id: internal.org.id }).whereRaw("action like '%renew%'");
  assert.equal(renewals.length, 0);
});

test('trial expiry reverts to free and dunning suspends unpaid accounts', async () => {
  const t = await newTenant('Trialist');
  const tr = await t.api('post', '/billing/trial').send({ plan_code: 'professional' });
  assert.equal(tr.status, 200, JSON.stringify(tr.body));
  assert.equal((await t.api('get', '')).body.entitlements.plan.code, 'professional');
  // A second trial is not allowed.
  assert.notEqual((await t.api('post', '/billing/trial').send({ plan_code: 'business' })).status, 200);

  c.clock.advance(15 * 86400000);
  try { await c.lifecycle.runLifecycleJobs(); } finally { c.clock.reset(); }
  assert.equal((await t.api('get', '')).body.entitlements.plan.code, 'free');

  // Paid customer who stops paying: renewal → past_due → grace → suspended.
  const p = await newTenant('Nonpayer');
  await subscribe(p, 'essential');
  const step = async (days) => { c.clock.advance(days * 86400000); await c.lifecycle.runLifecycleJobs(); };
  try {
    await step(31); // renewal invoice issued, unpaid
    await step(1);
    await step(10); // beyond grace period (7 days)
    await step(1);
    const sub = await c.db('subscriptions').where({ org_id: p.org.id, is_current: true }).first();
    assert.ok(['past_due', 'suspended'].includes(sub.status), `status ${sub.status}`);
    await step(31);
    const sub2 = await c.db('subscriptions').where({ org_id: p.org.id, is_current: true }).first();
    const org = await c.db('organizations').where({ id: p.org.id }).first();
    assert.ok(['suspended', 'expired'].includes(sub2.status) || ['suspended', 'expired'].includes(org.lifecycle_status), `${sub2.status}/${org.lifecycle_status}`);
  } finally { c.clock.reset(); }
});
