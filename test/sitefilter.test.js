import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, teardown, newTenant, subscribe, addWebsite } from './helpers.js';

let c;
before(async () => { c = await setup(); });
after(teardown);

test('contacts by website: its own contacts and customers who chatted on it; all 500 newest without a filter', async () => {
  const t = await newTenant('SiteFilter');
  await subscribe(t, 'business');
  const a = (await addWebsite(t, 'pos-a.lk')).body.website;
  const b = (await addWebsite(t, 'sms-b.lk')).body.website;
  const add = async (name, website_id) => { const r = await t.api('post', '/contacts').send({ name, website_id }); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.contact; };
  const onA = await add('Only A', a.id); const onB = await add('Only B', b.id); const both = await add('Both', a.id);
  // "Both" also chatted on website B.
  await c.db('conversations').insert({ id: crypto.randomUUID(), org_id: t.org.id, website_id: b.id, contact_id: both.id, status: 'open', channel: 'widget', tags: '[]', created_at: new Date().toISOString(), last_message_at: new Date().toISOString() });
  const names = async (q) => (await t.api('get', `/contacts${q}`)).body.contacts.map((x) => x.name).sort();
  assert.deepEqual(await names(`?website_id=${a.id}`), ['Both', 'Only A']);
  assert.deepEqual(await names(`?website_id=${b.id}`), ['Both', 'Only B']);
  assert.deepEqual(await names(''), ['Both', 'Only A', 'Only B']);
  assert.deepEqual(await names('?website_id=nope'), []);
  assert.ok(onA && onB);
});
