import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newTenant, subscribe } from './helpers.js';

let c; let ec; let mb;
before(async () => {
  c = await setup();
  ec = await import('../src/services/emailcampaigns.js'); mb = await import('../src/services/emailinbox.js');
});
after(teardown);

test('lead finder → email campaign: ticked businesses with an email become the only audience, {business} filled', async () => {
  const t = await newTenant('LeadMail');
  await subscribe(t, 'business');
  const box = await t.api('post', '/mailboxes').send({ email: 'contact@pos.example', password: 'secret-pass', display_name: 'POSSystem.lk' });
  assert.equal(box.status, 201, JSON.stringify(box.body));
  // An existing customer who must NOT get the lead campaign.
  assert.equal((await t.api('post', '/contacts').send({ name: 'Old Customer', email: 'old@x.example' })).status, 201);
  const now = new Date().toISOString();
  const lead = (id, name, emails, extra = {}) => ({ id, org_id: t.org.id, source: 'osm', source_ref: `node/${id}`, name, category: 'hardware', emails: JSON.stringify(emails), status: 'new', created_at: now, crawled_at: now, ...extra });
  await c.db('found_leads').insert([
    lead('l1', 'Kandy Hardware Stores', [{ email: 'sales@kandyhw.example', found_on: 'https://kandyhw.example/' }]),
    lead('l2', 'Lanka Paints', [{ email: 'hello@lankapaints.example' }]),
    lead('l3', 'No Mail Shop', [], { phone: '0771234567' }),
  ]);

  const none = await t.api('post', '/lead-finder/leads/email').send({ ids: ['l3'] });
  assert.equal(none.status, 400);
  const r = await t.api('post', '/lead-finder/leads/email').send({ ids: ['l1', 'l2', 'l3'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.contact_ids.length, 2); assert.equal(r.body.without_email, 1); assert.equal(r.body.added, 2);
  // Asking again links to the same contacts instead of adding them twice.
  const again = await t.api('post', '/lead-finder/leads/email').send({ ids: ['l1', 'l2'] });
  assert.deepEqual(again.body.contact_ids.sort(), r.body.contact_ids.sort());

  const aud = await t.api('post', '/email-campaigns/audience').send({ contact_ids: r.body.contact_ids });
  assert.deepEqual(aud.body.people.map((p) => p.email).sort(), ['hello@lankapaints.example', 'sales@kandyhw.example']);

  mb.testOutbox.length = 0;
  const camp = await t.api('post', '/email-campaigns').send({ mailbox_id: box.body.id, subject: 'A better till for {business}', body: 'Dear {business} team,\n\nHello', per_hour: 100, contact_ids: r.body.contact_ids, start: true });
  assert.equal(camp.status, 201, JSON.stringify(camp.body));
  assert.equal(camp.body.total_count, 2); assert.deepEqual(camp.body.audience.contact_ids.sort(), r.body.contact_ids.sort());
  await ec.runEmailCampaignTick();
  assert.deepEqual(mb.testOutbox.map((m) => m.to.address || m.to).sort(), ['hello@lankapaints.example', 'sales@kandyhw.example']);
  const k = mb.testOutbox.find((m) => (m.to.address || m.to) === 'sales@kandyhw.example');
  assert.equal(k.subject, 'A better till for Kandy Hardware Stores');
  assert.match(k.text, /^Dear Kandy Hardware Stores team,/);
});
