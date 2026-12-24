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

test('email campaign to verified emails from previous campaigns only: verified or delivered, never bounced, complained, invalid or unsubscribed', async () => {
  const t = await newTenant('Proven'); await subscribe(t, 'business');
  const other = await newTenant('ProvenOther'); await subscribe(other, 'business');
  const at = new Date().toISOString();
  const box = await t.api('post', '/mailboxes').send({ email: 'contact@sms.example', password: 'secret-pass', display_name: 'e-SMS.lk' });
  const camp = (id, org) => ({ id, org_id: org, mailbox_id: 'm', name: id, subject: 's', body: 'b', status: 'done', created_at: at });
  await c.db('email_campaigns').insert([camp('pv1', t.org.id), camp('pv2', t.org.id), camp('pv3', other.org.id)]);
  const names = ['delivered', 'verified', 'bounced', 'later-bounced', 'spam', 'gone', 'unknown', 'left', 'never', 'elsewhere'];
  const ids = {};
  for (const n of names) ids[n] = (await t.api('post', '/contacts').send({ name: n, email: `${n}@pv.example` })).body.id;
  let i = 0; const rec = (campaign_id, n, extra = {}, org = t.org.id) => ({ id: `pvr${i++}`, org_id: org, campaign_id, email: `${n}@pv.example`, status: 'sent', sent_at: at, ...extra });
  const rows = [rec('pv1', 'delivered', { delivered_at: at }), rec('pv1', 'verified'), rec('pv1', 'bounced', { bounced_at: at, bounce_type: 'permanent' }), rec('pv1', 'later-bounced', { delivered_at: at }), rec('pv2', 'later-bounced', { bounced_at: at }),
    rec('pv1', 'spam', { delivered_at: at, complained_at: at }), rec('pv1', 'gone', { delivered_at: at }), rec('pv1', 'unknown'), rec('pv1', 'left', { delivered_at: at }), rec('pv3', 'elsewhere', { delivered_at: at }, other.org.id)];
  for (const r of rows) await c.db('email_campaign_recipients').insert(r);
  await c.db('email_verifications').insert([['verified', 'valid'], ['gone', 'invalid'], ['never', 'valid']].map(([n, status]) => ({ email: `${n}@pv.example`, status, checked_at: at })));
  await c.db('contacts').where({ org_id: t.org.id, email: 'left@pv.example' }).update({ email_opt_out: true });

  const emails = (r) => r.body.people.map((p) => p.email).sort();
  assert.deepEqual(emails(await t.api('post', '/email-campaigns/audience').send({ proven: true })), ['delivered@pv.example', 'verified@pv.example']);
  assert.equal((await t.api('post', '/email-campaigns/audience').send({})).body.count, 9, 'everyone but the unsubscribed');
  const made = await t.api('post', '/email-campaigns').send({ mailbox_id: box.body.id, subject: 'SMS', body: 'Hello', proven: true, start: true });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.total_count, 2); assert.equal(made.body.audience.proven, true);
});
