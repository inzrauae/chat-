import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { teardown, setup, newTenant, newUser, addWebsite, subscribe } from './helpers.js';

let c;
before(async () => { c = await setup(); });
after(teardown);

// Scenario 1 — two subscribers create completely isolated workspaces.
test('two subscribers get isolated workspaces', async () => {
  const a = await newTenant('Alpha');
  const b = await newTenant('Beta');
  assert.notEqual(a.org.id, b.org.id);

  const wa = await addWebsite(a, 'Alpha shop', 'https://alpha.example');
  assert.equal(wa.status, 201);
  const wb = await addWebsite(b, 'Beta blog', 'https://beta.example');
  assert.equal(wb.status, 201);

  const la = await a.api('get', '/websites');
  const lb = await b.api('get', '/websites');
  assert.deepEqual(la.body.websites.map((w) => w.name), ['Alpha shop']);
  assert.deepEqual(lb.body.websites.map((w) => w.name), ['Beta blog']);

  const orgsA = await a.as('get', '/api/orgs');
  assert.deepEqual(orgsA.body.organizations.map((o) => o.id), [a.org.id]);

  // Each workspace has its own default business and owner membership only.
  const ta = await a.api('get', '/team');
  assert.equal(ta.body.members.length, 1);
  assert.equal(ta.body.members[0].user_id, a.user.id);
});

// Scenario 2 — one subscriber attempts to access another subscriber's data.
test('cross-tenant access is refused with 404 and foreign references are rejected', async () => {
  const a = await newTenant('Gamma');
  const b = await newTenant('Delta');
  const site = (await addWebsite(a, 'Gamma site')).body.website;

  // Directly addressing the other org → 404 (existence is not revealed).
  for (const path of ['', '/websites', `/websites/${site.id}`, '/billing', '/team', '/contacts', '/conversations', '/export']) {
    const r = await b.as('get', `/api/orgs/${a.org.id}${path}`);
    assert.equal(r.status, 404, `GET ${path} should be 404, got ${r.status}`);
  }
  const del = await b.as('delete', `/api/orgs/${a.org.id}/websites/${site.id}`);
  assert.equal(del.status, 404);

  // Using another tenant's object id inside your own workspace → not found / rejected.
  const viaOwn = await b.api('get', `/websites/${site.id}`);
  assert.equal(viaOwn.status, 400);
  const bizA = (await a.api('get', '/businesses')).body.businesses[0];
  const steal = await b.api('post', '/websites').send({ name: 'Hijack', business_id: bizA.id });
  assert.equal(steal.status, 400);

  // A visitor from tenant A's widget cannot post into tenant B's widget.
  const siteB = (await addWebsite(b, 'Delta site')).body.website;
  const s = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({ url: 'https://gamma.example/' });
  const tokenA = s.body.visitor_token;
  const cross = await c.request.post(`/widget/v1/${siteB.widget_key}/messages`).set('x-visitor-token', tokenA).send({ body: 'hello' });
  assert.equal(cross.status, 401);

  // Unauthenticated access is refused.
  assert.equal((await c.request.get(`/api/orgs/${a.org.id}`)).status, 401);
});

// Scenario 5 — a website identifier routes chats to the correct organisation.
test('widget key routes conversations to the owning organisation and website', async () => {
  const a = await newTenant('Epsilon');
  const b = await newTenant('Zeta');
  await subscribe(a, 'business');
  const s1 = (await addWebsite(a, 'Store one', 'https://one.example')).body.website;
  const s2 = (await addWebsite(a, 'Store two', 'https://two.example')).body.website;
  const sb = (await addWebsite(b, 'Zeta site', 'https://zeta.example')).body.website;

  async function chatOn(site, text) {
    const sess = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({ url: `${site.url}/page` });
    assert.equal(sess.status, 200);
    const m = await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', sess.body.visitor_token).send({ body: text, email: 'v@visitor.test' });
    assert.equal(m.status, 201, JSON.stringify(m.body));
    return m.body.conversation_id;
  }
  const c1 = await chatOn(s1, 'question for store one');
  const c2 = await chatOn(s2, 'question for store two');
  const c3 = await chatOn(sb, 'question for zeta');

  const conv = async (id) => c.db('conversations').where({ id }).first();
  assert.equal((await conv(c1)).website_id, s1.id);
  assert.equal((await conv(c1)).org_id, a.org.id);
  assert.equal((await conv(c2)).website_id, s2.id);
  assert.equal((await conv(c3)).org_id, b.org.id);

  const inboxA = (await a.api('get', '/conversations')).body.conversations.map((x) => x.id).sort();
  assert.deepEqual(inboxA, [c1, c2].sort());
  const inboxB = (await b.api('get', '/conversations')).body.conversations.map((x) => x.id);
  assert.deepEqual(inboxB, [c3]);

  // Unknown key → 404; contacts created from the visitor email live only in tenant A.
  assert.equal((await c.request.get('/widget/v1/wk_doesnotexist/config')).status, 404);
  const contactsB = (await b.api('get', '/contacts')).body;
  assert.ok(!JSON.stringify(contactsB).includes(c1));
});

// Scenario 6 — multiple websites share the same support team.
test('one support team answers chats from every website in the workspace', async () => {
  const owner = await newTenant('Eta');
  await subscribe(owner, 'business');
  const s1 = (await addWebsite(owner, 'Brand A', 'https://a.example')).body.website;
  const s2 = (await addWebsite(owner, 'Brand B', 'https://b.example')).body.website;

  const agent = await newUser('Agent Smith');
  const inv = await owner.api('post', '/invitations').send({ email: agent.user.email, role: 'agent' });
  assert.equal(inv.status, 201);
  const acc = await agent.as('post', `/api/auth/invitations/${inv.body.token}/accept`).send({});
  assert.equal(acc.status, 200, JSON.stringify(acc.body));

  const ids = [];
  for (const s of [s1, s2]) {
    const sess = await c.request.post(`/widget/v1/${s.widget_key}/session`).send({});
    const m = await c.request.post(`/widget/v1/${s.widget_key}/messages`).set('x-visitor-token', sess.body.visitor_token).send({ body: `hi ${s.name}` });
    ids.push(m.body.conversation_id);
  }
  const agentView = await agent.as('get', `/api/orgs/${owner.org.id}/conversations`);
  assert.equal(agentView.status, 200);
  assert.deepEqual(agentView.body.conversations.map((x) => x.id).sort(), ids.sort());

  // The same agent replies on both websites.
  for (const id of ids) {
    const r = await agent.as('post', `/api/orgs/${owner.org.id}/conversations/${id}/messages`).send({ body: 'Happy to help!' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  // The agent now belongs to two orgs (their own + the team) and can switch between them.
  const mine = (await agent.as('get', '/api/orgs')).body.organizations.map((o) => o.id);
  assert.ok(mine.includes(owner.org.id) && mine.length === 2);
  // Agents cannot perform admin actions.
  assert.equal((await agent.as('post', `/api/orgs/${owner.org.id}/websites`).send({ name: 'nope' })).status, 403);
});

// Scenario 10 — agency client workspaces remain isolated from one another.
test('agency client workspaces are isolated from each other', async () => {
  const agency = await newTenant('Agency');
  const root = await (await import('./helpers.js')).platformAdmin();
  assert.equal((await root.as('post', `/api/admin/organizations/${agency.org.id}/subscription`).send({ plan_code: 'enterprise', interval: 'month', currency: 'USD' })).status, 200);
  assert.equal((await root.as('patch', `/api/admin/organizations/${agency.org.id}`).send({ is_agency: true })).status, 200);

  const ca = await agency.api('post', '/clients').send({ name: 'Client A', client_limits: { max_websites: 2 } });
  const cb = await agency.api('post', '/clients').send({ name: 'Client B' });
  assert.equal(ca.status, 201, JSON.stringify(ca.body));
  assert.equal(cb.status, 201);
  const A = ca.body.client.id; const B = cb.body.client.id;

  // Agency owner manages both clients.
  assert.equal((await agency.as('post', `/api/orgs/${A}/websites`).send({ name: 'A site' })).status, 201);
  assert.equal((await agency.as('post', `/api/orgs/${B}/websites`).send({ name: 'B site' })).status, 201);
  const listA = (await agency.as('get', `/api/orgs/${A}/websites`)).body.websites.map((w) => w.name);
  assert.deepEqual(listA, ['A site']);

  // Client caps are enforced on top of the agency plan.
  assert.equal((await agency.as('post', `/api/orgs/${A}/websites`).send({ name: 'A2' })).status, 201);
  const over = await agency.as('post', `/api/orgs/${A}/websites`).send({ name: 'A3' });
  assert.equal(over.status, 402);
  assert.equal(over.body.error.code, 'limit_reached');

  // An agency agent assigned to client A cannot reach client B or the agency itself.
  const staff = await newUser('Agency Agent');
  const inv = await agency.api('post', '/invitations').send({ email: staff.user.email, role: 'agent' });
  await staff.as('post', `/api/auth/invitations/${inv.body.token}/accept`).send({});
  assert.equal((await agency.api('post', `/clients/${A}/agents`).send({ user_id: staff.user.id })).status, 200);
  assert.equal((await staff.as('get', `/api/orgs/${A}/websites`)).status, 200);
  assert.equal((await staff.as('get', `/api/orgs/${B}/websites`)).status, 404);
  assert.equal((await staff.as('get', `/api/orgs/${agency.org.id}/clients`)).status, 403);

  // A member of client A (e.g. the client's own staff) cannot see the agency or client B.
  const clientUser = await newUser('Client staff');
  const inv2 = await agency.as('post', `/api/orgs/${A}/invitations`).send({ email: clientUser.user.email, role: 'admin' });
  assert.equal(inv2.status, 201, JSON.stringify(inv2.body));
  await clientUser.as('post', `/api/auth/invitations/${inv2.body.token}/accept`).send({});
  assert.equal((await clientUser.as('get', `/api/orgs/${A}`)).status, 200);
  assert.equal((await clientUser.as('get', `/api/orgs/${B}`)).status, 404);
  assert.equal((await clientUser.as('get', `/api/orgs/${agency.org.id}`)).status, 404);

  // A different agency cannot touch these clients.
  const rival = await newTenant('Rival');
  assert.equal((await rival.as('get', `/api/orgs/${A}`)).status, 404);
  assert.ok([403, 404].includes((await rival.api('post', `/clients/${A}/agents`).send({ user_id: rival.user.id })).status));
});
