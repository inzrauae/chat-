// Personal mode: one private workspace, chat dashboard only.
process.env.PERSONAL_MODE = 'true';
process.env.OWNER_EMAIL = 'me@personal.test';
process.env.OWNER_PASSWORD = 'Owner-password-123';
process.env.OWNER_NAME = 'Me';
process.env.WORKSPACE_NAME = 'My Shop';

const { test, before, after } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { setup, teardown } = await import('./helpers.js');

let c;
before(async () => { c = await setup(); });
after(teardown);

async function login() {
  const r = await c.request.post('/api/auth/login').send({ email: 'me@personal.test', password: 'Owner-password-123' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token;
}

test('personal mode: owner login gets one workspace with every feature and no billing restrictions', async () => {
  const token = await login();
  const me = await c.request.get('/api/auth/me').set('Authorization', `Bearer ${token}`);
  assert.equal(me.body.user.platform_role ?? null, null);
  assert.equal(me.body.organizations.length, 1);
  assert.equal(me.body.organizations[0].name, 'My Shop');
  const org = await c.request.get(`/api/orgs/${me.body.organizations[0].id}`).set('Authorization', `Bearer ${token}`);
  assert.equal(org.status, 200);
  assert.equal(org.body.entitlements.plan.code, 'internal');
  assert.equal(org.body.entitlements.restricted, false);
  // Seeding again must not create a second workspace.
  const { seedDefaults } = await import('../src/db/seed.js');
  await seedDefaults();
  assert.equal(await c.db('organizations').where({ owner_user_id: me.body.user.id }).count({ n: '*' }).then((r) => Number(r[0].n)), 1);
});

test('personal mode: public signup, platform admin and affiliate are disabled', async () => {
  const cfg = await c.request.get('/api/public/config');
  assert.equal(cfg.body.personal_mode, true);
  assert.equal(cfg.body.signup_enabled, false);
  const reg = await c.request.post('/api/auth/register').send({ name: 'X', email: 'x@personal.test', password: 'Passw0rd-123' });
  assert.equal(reg.status, 403);
  assert.equal((await c.request.get('/signup')).headers.location, '/login');
  const token = await login();
  assert.equal((await c.request.get('/admin').set('Authorization', `Bearer ${token}`)).headers.location, '/app');
  assert.equal((await c.request.get('/api/admin/me').set('Authorization', `Bearer ${token}`)).status, 404);
  assert.equal((await c.request.get('/api/affiliate/me').set('Authorization', `Bearer ${token}`)).status, 404);
});
