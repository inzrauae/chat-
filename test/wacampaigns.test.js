import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, teardown, newTenant, subscribe, addWebsite } from './helpers.js';

let c; let wa; let camp;
before(async () => { c = await setup(); wa = await import('../src/services/whatsapp.js'); camp = await import('../src/services/wacampaigns.js'); });
after(teardown);

const SECRET = 'camp-secret';
const PHONE_ID = '7770001112223';
const signed = (payload) => {
  const raw = JSON.stringify(payload);
  return c.request.post('/api/webhooks/whatsapp').set('content-type', 'application/json')
    .set('x-hub-signature-256', `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`).send(raw);
};
const value = (v) => ({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: PHONE_ID }, ...v } }] }] });
const incoming = (from, text, name = 'Customer') => signed(value({ contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, id: `wamid.${crypto.randomUUID()}`, timestamp: '1', type: 'text', text: { body: text } }] }));
const status = (id, s) => signed(value({ statuses: [{ id, status: s, recipient_id: 'x', timestamp: '1' }] }));
const campaign = async (t, id) => (await t.api('get', `/wa-campaigns/${id}`)).body;

test('whatsapp campaigns: templates, import, send, delivery tracking, replies and STOP', async () => {
  const t = await newTenant('Camp');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  const num = await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: PHONE_ID, waba_id: '8880001112223', access_token: 'tok', app_secret: SECRET });
  assert.equal(num.status, 201, JSON.stringify(num.body));
  const listed = await t.api('get', '/wa-campaigns');
  assert.equal(listed.body.available, true); assert.equal(listed.body.numbers[0].has_waba, true);

  // Templates are created at Meta and need approval before they can be sent.
  assert.equal((await t.api('post', '/wa-templates').send({ integration_id: num.body.id, name: 'Bad Name!', body: 'Hi' })).status, 400);
  assert.equal((await t.api('post', '/wa-templates').send({ integration_id: num.body.id, name: 'offer', body: 'Hi {{1}}, {{3}}', examples: ['a', 'b'] })).status, 400, 'placeholders must be in order');
  const tpl = await t.api('post', '/wa-templates').send({ integration_id: num.body.id, name: 'new year offer', language: 'en', body: 'Hi {{1}}! Get {{2}} off our POS this week.', examples: ['Kasun', '20%'], footer: 'Reply STOP to unsubscribe' });
  assert.equal(tpl.status, 201, JSON.stringify(tpl.body)); assert.equal(tpl.body.name, 'new_year_offer'); assert.equal(tpl.body.status, 'PENDING');
  const tpls = await t.api('get', `/wa-templates?integration_id=${num.body.id}`);
  const mine = tpls.body.items.find((x) => x.name === 'new_year_offer');
  assert.equal(mine.params, 2); assert.equal(mine.footer, 'Reply STOP to unsubscribe');

  // Import contacts.
  const imp = await t.api('post', '/contacts/import').send({ text: '0771111111, Kasun Silva\n+94 77 222 2222, Nimali\nnot a number\n94000000001, Wrong Number', tags: ['promo'] });
  assert.equal(imp.status, 200); assert.equal(imp.body.created, 3); assert.equal(imp.body.invalid.length, 1);
  const again = await t.api('post', '/contacts/import').send({ text: '+94771111111', tags: ['vip'] });
  assert.equal(again.body.updated, 1, 'same number in another format updates the contact');
  assert.equal((await t.api('post', '/wa-campaigns/audience').send({ tags: ['promo'] })).body.count, 3);
  assert.equal((await t.api('post', '/wa-campaigns/audience').send({ tags: ['vip'] })).body.count, 1);

  const base = { name: 'New year', integration_id: num.body.id, template_name: 'new_year_offer', template_language: 'en', variables: ['{name}', '20%'], tags: ['promo'], consent: true, send: 'now' };
  assert.equal((await t.api('post', '/wa-campaigns').send(base)).status, 400, 'pending templates cannot be sent');
  wa.testTemplates.find((x) => x.name === 'new_year_offer').status = 'APPROVED';
  assert.equal((await t.api('post', '/wa-campaigns').send({ ...base, consent: false })).status, 400, 'consent is required');
  assert.equal((await t.api('post', '/wa-campaigns').send({ ...base, variables: ['{name}'] })).status, 400, 'every placeholder needs a value');

  const created = await t.api('post', '/wa-campaigns').send(base);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.status, 'sending'); assert.equal(created.body.total_count, 3);
  wa.testOutbox.length = 0;
  await camp.runCampaignTick();
  let d = await campaign(t, created.body.id);
  assert.equal(d.campaign.sent_count, 2); assert.equal(d.campaign.failed_count, 1);
  assert.match(d.recipients.find((r) => r.status === 'failed').error, /could not be delivered/);
  const toKasun = wa.testOutbox.find((r) => r.body?.to === '94771111111');
  assert.equal(toKasun.body.template.name, 'new_year_offer');
  assert.deepEqual(toKasun.body.template.components[0].parameters.map((p) => p.text), ['Kasun', '20%'], '{name} becomes the first name');
  await camp.runCampaignTick();
  assert.equal((await campaign(t, created.body.id)).campaign.status, 'done');

  // Delivery statuses from Meta.
  const kasun = d.recipients.find((r) => r.phone === '94771111111');
  await status(kasun.wamid, 'delivered'); await status(kasun.wamid, 'delivered'); await status(kasun.wamid, 'read');
  const nimali = d.recipients.find((r) => r.phone === '94772222222');
  await status(nimali.wamid, 'read'); // read without a delivered event counts as delivered too
  d = await campaign(t, created.body.id);
  assert.equal(d.campaign.delivered_count, 2); assert.equal(d.campaign.read_count, 2);

  // A reply counts for the campaign and the agent sees what the customer is answering.
  assert.equal((await incoming('94771111111', 'Yes, interested!', 'Kasun Silva')).status, 200);
  d = await campaign(t, created.body.id);
  assert.equal(d.campaign.replied_count, 1);
  const conv = await c.db('conversations').where({ org_id: t.org.id, channel: 'whatsapp' }).first();
  const msgs = await c.db('messages').where({ conversation_id: conv.id }).orderBy('created_at');
  assert.match(msgs[0].body, /Campaign "New year" sent:\nHi Kasun! Get 20% off/);
  assert.equal(msgs[1].body, 'Yes, interested!');

  // STOP unsubscribes; START subscribes again.
  await incoming('94772222222', 'stop', 'Nimali');
  const nimaliContact = await c.db('contacts').where({ org_id: t.org.id, phone: '+94772222222' }).first();
  assert.ok(nimaliContact.wa_opt_out);
  assert.equal((await t.api('post', '/wa-campaigns/audience').send({ tags: ['promo'] })).body.count, 2);
  const nconv = await c.db('conversations').where({ org_id: t.org.id, channel: 'whatsapp', visitor_id: (await c.db('visitors').where({ phone: '+94772222222' }).first()).id }).first();
  assert.ok(await c.db('messages').where({ conversation_id: nconv.id, sender_type: 'system' }).where('body', 'like', '%replied STOP%').first());
  await incoming('94772222222', 'START', 'Nimali');
  assert.ok(!(await c.db('contacts').where({ id: nimaliContact.id }).first()).wa_opt_out);

  // A payment problem pauses the campaign with an explanation; resume and cancel work.
  await t.api('post', '/contacts/import').send({ text: '94000000002, Pay Problem', tags: ['pay'] });
  const pay = await t.api('post', '/wa-campaigns').send({ ...base, name: 'Pay', tags: ['pay'] });
  await camp.runCampaignTick();
  d = await campaign(t, pay.body.id);
  assert.equal(d.campaign.status, 'paused'); assert.match(d.campaign.last_error, /payment method/);
  assert.equal(d.recipients[0].status, 'queued', 'the message is retried after resuming');
  assert.equal((await t.api('post', `/wa-campaigns/${pay.body.id}/resume`)).body.status, 'sending');
  assert.equal((await t.api('post', `/wa-campaigns/${pay.body.id}/cancel`)).body.status, 'cancelled');
  assert.equal((await t.api('delete', `/wa-campaigns/${pay.body.id}`)).status, 200);

  // Scheduled campaigns start when due.
  const later = await t.api('post', '/wa-campaigns').send({ ...base, name: 'Later', tags: ['vip'], send: 'schedule', scheduled_at: new Date(Date.now() + 3600000).toISOString() });
  assert.equal(later.body.status, 'scheduled');
  await camp.runCampaignTick();
  assert.equal((await campaign(t, later.body.id)).campaign.status, 'scheduled', 'not yet');
  await c.db('wa_campaigns').where({ id: later.body.id }).update({ scheduled_at: new Date(Date.now() - 1000).toISOString() });
  await camp.runCampaignTick();
  d = await campaign(t, later.body.id);
  assert.equal(d.campaign.sent_count, 1);

  // Other workspaces cannot see it.
  const other = await newTenant('Other');
  assert.equal((await other.api('get', `/wa-campaigns/${later.body.id}`)).status, 404);
});

test('whatsapp campaigns: need the Business plan', async () => {
  const t = await newTenant('CampPlan');
  await subscribe(t, 'essential');
  assert.equal((await t.api('post', '/wa-campaigns').send({ name: 'x', integration_id: 'x', template_name: 'x', template_language: 'en' })).status, 402);
  assert.equal((await t.api('get', '/wa-campaigns')).body.available, false);
});

test('waDigits turns local and international numbers into WhatsApp format', () => {
  assert.equal(camp.waDigits('0771234567'), '94771234567');
  assert.equal(camp.waDigits('+94 77 123 4567'), '94771234567');
  assert.equal(camp.waDigits('0094771234567'), '94771234567');
  assert.equal(camp.waDigits('771234567'), '94771234567');
  assert.equal(camp.waDigits('+1 555 123 4567'), '15551234567');
  assert.equal(camp.waDigits('abc'), null);
});

test('whatsapp campaigns: audience filters by website, lead stage and source, and unticked contacts are left out', async () => {
  const t = await newTenant('CampF');
  await subscribe(t, 'business');
  const pos = (await addWebsite(t, 'possystem.lk')).body.website;
  const sms = (await addWebsite(t, 'e-sms.lk')).body.website;
  await t.api('post', '/contacts/import').send({ text: '0771000001, Pos New\n0771000002, Pos Won', website_id: pos.id });
  await t.api('post', '/contacts/import').send({ text: '0771000003, Sms Lead', website_id: sms.id });
  const byName = async (n) => c.db('contacts').where({ org_id: t.org.id, name: n }).first();
  await c.db('contacts').where({ id: (await byName('Pos Won')).id }).update({ stage: 'won', source: 'google_ads' });
  await c.db('contacts').where({ id: (await byName('Sms Lead')).id }).update({ stage: 'interested', source: 'organic' });
  const aud = async (b) => (await t.api('post', '/wa-campaigns/audience').send(b)).body;

  assert.equal((await aud({})).count, 3, 'no filters = everyone with a number');
  assert.equal((await aud({ website_ids: [pos.id] })).count, 2);
  assert.equal((await aud({ website_ids: [pos.id, sms.id] })).count, 3);
  assert.deepEqual((await aud({ stages: ['new'] })).people.map((p) => p.name), ['Pos New'], 'contacts without a stage count as new leads');
  assert.equal((await aud({ website_ids: [sms.id], stages: ['interested'] })).count, 1);
  assert.equal((await aud({ sources: ['google_ads'] })).people[0].website, 'possystem.lk');
  assert.equal((await aud({ sources: ['direct'] })).count, 1, 'contacts without a source count as direct');

  const people = await camp.buildAudience(t.org.id, { website_ids: [pos.id], exclude: [(await byName('Pos New')).id] });
  assert.deepEqual(people.map((p) => p.name), ['Pos Won'], 'unticked contact is not messaged');
  assert.deepEqual(camp.normalizeAudience({ website_id: pos.id, tags: ['a', 'a'] }).website_ids, [pos.id], 'old single-website campaigns still work');
});
