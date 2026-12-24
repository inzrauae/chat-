import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newTenant, subscribe } from './helpers.js';

let c; let ev; let v;
before(async () => { c = await setup(); ev = await import('../src/services/emailverifier.js'); v = await import('../src/lib/emailverify.js'); v._resetVerify(); });
after(teardown);

test('email verifier: a pasted list is checked in the background; results by kind, Check again, CSV data, one address, Lead finder and contacts lists; Lead finder shows each address\'s result', async () => {
  const t = await newTenant('Verifier');
  await subscribe(t, 'business');
  const text = 'Name,Email\nShop,Sales@Shop.example\nGone,nobox@shop.example\nAny,hi@catchall.example\nLater,a@greylist.example\nFake,you@example.com\ndup: sales@shop.example';
  const made = await t.api('post', '/email-verifier').send({ text, name: 'My list' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.total, 5, 'every address picked out once');
  assert.equal(made.body.counts.pending, 5);
  assert.equal((await t.api('post', '/email-verifier').send({ text: 'no addresses here' })).status, 400);
  await ev.runEmailVerifyTick(); await ev.runEmailVerifyTick();
  let l = (await t.api('get', `/email-verifier/${made.body.id}`)).body;
  assert.equal(l.status, 'done');
  assert.deepEqual(l.counts, { valid: 1, invalid: 2, risky: 1, unknown: 1, pending: 0 });
  const by = Object.fromEntries(l.items.map((i) => [i.email, i]));
  assert.equal(by['sales@shop.example'].label, 'Verified');
  assert.match(by['nobox@shop.example'].reason, /does not exist/);
  assert.equal((await t.api('get', `/email-verifier/${made.body.id}?filter=valid`)).body.items.length, 1);
  // Check again: the address not verified yet is asked again.
  const re = await t.api('post', `/email-verifier/${made.body.id}/recheck`);
  assert.equal(re.body.status, 'running'); assert.equal(re.body.counts.pending, 1);
  await ev.runEmailVerifyTick();
  l = (await t.api('get', `/email-verifier/${made.body.id}`)).body;
  assert.equal(l.counts.unknown, 1); assert.equal(l.counts.pending, 0);
  assert.equal((await c.db('email_verifications').where({ email: 'a@greylist.example' }).first()).tries, 1, 'asked afresh');
  // One address now.
  const one = await t.api('post', '/email-verifier/check').send({ email: 'orders@two.example' });
  assert.equal(one.body.status, 'valid'); assert.equal(one.body.label, 'Verified');
  // Another workspace cannot see the list.
  const other = await newTenant('Other'); await subscribe(other, 'business');
  assert.equal((await other.api('get', `/email-verifier/${made.body.id}`)).status, 404);
  assert.equal((await other.api('get', '/email-verifier')).body.items.length, 0);

  // From Lead finder (ticked businesses) and from Contacts.
  const at = new Date().toISOString();
  await c.db('lead_searches').insert({ id: 'evs', org_id: t.org.id, category: 'hardware', area: 'LK-11', source: 'osm', status: 'done', created_at: at, updated_at: at });
  await c.db('found_leads').insert([{ id: 'ev1', org_id: t.org.id, search_id: 'evs', source: 'osm', source_ref: 'n/1', name: 'A', category: 'hardware', emails: JSON.stringify([{ email: 'sales@shop.example' }, { email: 'x@nomx-z.example' }]), status: 'new', created_at: at },
    { id: 'ev2', org_id: t.org.id, search_id: 'evs', source: 'osm', source_ref: 'n/2', name: 'B', category: 'hardware', emails: JSON.stringify([{ email: 'b@b.example' }]), status: 'new', created_at: at }]);
  const lf = await t.api('post', '/email-verifier').send({ source: 'lead_finder', ids: ['ev1'] });
  assert.equal(lf.status, 201); assert.equal(lf.body.total, 2, 'only the ticked business');
  await ev.runEmailVerifyTick();
  const leads = (await t.api('get', '/lead-finder/leads')).body.items;
  const a = leads.find((x) => x.id === 'ev1');
  assert.equal(a.emails[0].verify.status, 'valid'); assert.equal(a.emails[1].verify.status, 'invalid');
  assert.equal(leads.find((x) => x.id === 'ev2').emails[0].verify, undefined, 'not checked yet');
  await t.api('post', '/contacts').send({ name: 'C', email: 'c@contact.example' });
  const cs = await t.api('post', '/email-verifier').send({ source: 'contacts' });
  assert.equal(cs.status, 201); assert.ok(cs.body.total >= 1);
  assert.equal((await t.api('get', '/email-verifier')).body.items.length, 3);
  assert.equal((await t.api('post', `/email-verifier/${cs.body.id}/delete`)).body.ok, true);
  assert.equal((await t.api('get', '/email-verifier')).body.items.length, 2);
});

test('email verifier: while this server cannot reach mail servers (port 25 blocked) addresses wait, and the list says why', async () => {
  v._resetVerify();
  const t = await newTenant('Blocked'); await subscribe(t, 'business');
  for (let i = 0; i < 4; i++) await v.checkEmail(`a@noport-b${i}.example`);
  const made = (await t.api('post', '/email-verifier').send({ text: 'one@fine.example two@fine.example' })).body;
  assert.match(made.waiting, /port 25 is blocked/);
  await ev.runEmailVerifyTick();
  assert.equal((await t.api('get', `/email-verifier/${made.id}`)).body.counts.pending, 2, 'nothing marked');
  v._resetVerify();
  await ev.runEmailVerifyTick();
  const l = (await t.api('get', `/email-verifier/${made.id}`)).body;
  assert.equal(l.counts.valid, 2); assert.equal(l.waiting, null);
});

test('email verification: several dead mail servers in a row do not count as port 25 blocked while an always-up server answers', async () => {
  v._resetVerify();
  const keep = v.verifyNet.reachable; v.verifyNet.reachable = async () => true;
  try {
    for (let i = 0; i < 6; i++) assert.equal((await v.checkEmail(`a@noport-dead${i}.example`)).status, 'unknown');
    assert.equal(v.port25Blocked(), false);
  } finally { v.verifyNet.reachable = keep; v._resetVerify(); }
});

test('lead autopilot: Run now answers straight away (the step goes on in the background)', async () => {
  const t = await newTenant('RunNow'); await subscribe(t, 'business');
  const box = (await t.api('post', '/mailboxes').send({ email: 'contact@pos.example', password: 'secret-pass' })).body;
  const made = (await t.api('post', '/lead-autopilot').send({ categories: ['hardware'], areas: ['LK-11'], source: 'osm', mailbox_id: box.id, subject: 'Hi', body: 'POS', use_manual: false })).body;
  const ap = await import('../src/services/leadautopilot.js');
  const keep = v.verifyNet.rcpt; let release; v.verifyNet.rcpt = () => new Promise((res) => { release = res; });
  await c.db('contacts').insert({ id: 'rn-c', org_id: t.org.id, name: 'x', email: 'slow@slow.example', stage: 'new', created_at: '2020-01-01T00:00:00.000Z' });
  try {
    const r = await t.api('post', `/lead-autopilot/${made.id}/run`);
    assert.equal(r.status, 200);
  } finally { v.verifyNet.rcpt = keep; release?.({ connected: true, replies: [{ code: 250, text: '250' }, { code: 550, text: '550' }] }); }
  assert.ok(ap);
});
