import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, teardown, newTenant, subscribe, addWebsite } from './helpers.js';

let c; let sales;
before(async () => { c = await setup(); sales = await import('../src/services/salesauto.js'); });
after(teardown);

const waitFor = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timed out'); };
const SECRET = 'sales-secret';
const say = (text, from = '94775550001', type = 'text', extra = {}) => {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '5550001112223', display_phone_number: '94701390139' },
    contacts: [{ wa_id: from, profile: { name: 'Nimal' } }], messages: [{ from, id: `wamid.${crypto.randomUUID()}`, timestamp: '1765000000', type, ...(type === 'text' ? { text: { body: text } } : extra) }] } }] }] });
  return c.request.post('/api/webhooks/whatsapp').set('content-type', 'application/json').set('x-hub-signature-256', `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`).send(raw);
};

test('sales pipeline: mark from the chat, automatic Interested / payment alert / Lost / back again', async () => {
  const t = await newTenant('Sales');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  assert.equal((await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '5550001112223', access_token: 'tok', app_secret: SECRET })).status, 201);
  const contact = () => c.db('contacts').where({ org_id: t.org.id, phone: '+94775550001' }).first();

  // Greeting only: stays a New lead.
  assert.equal((await say('Hi')).status, 200);
  const conv = await waitFor(async () => c.db('conversations').where({ org_id: t.org.id, channel: 'whatsapp' }).first());
  assert.equal((await contact()).stage, 'new');

  // Asks the price (in Singlish) → Interested automatically, with a team-only note in the chat and a 🔔.
  await say('POS system eka gana kiyada?');
  await waitFor(async () => (await contact()).stage === 'interested');
  assert.equal((await contact()).stage_reason, 'auto_interest');
  const notes = await c.db('messages').where({ conversation_id: conv.id, sender_type: 'system', is_internal_note: true });
  assert.ok(notes.some((n) => /Interested automatically/.test(n.body)));
  assert.ok(await c.db('notifications').where({ org_id: t.org.id, type: 'lead_update' }).first(), 'the team is told about the new interested lead');

  // Agent marks Quotation sent from the chat with an amount.
  const q = await t.api('post', `/conversations/${conv.id}/stage`).send({ stage: 'quotation', deal_value: 150000 });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  assert.equal(q.body.stage, 'quotation'); assert.equal(q.body.deal_value, 150000);
  assert.equal((await contact()).owner_user_id, t.user.id, 'whoever marks it first owns the lead');

  // Customer sends a photo after the quotation → "may have paid" alert (not an automatic Won).
  await say('', '94775550001', 'image', { image: { id: 'm1', mime_type: 'image/jpeg' } });
  await waitFor(async () => c.db('notifications').where({ user_id: t.user.id, type: 'lead_update' }).whereRaw("payload like '%may have paid%'").first());
  assert.equal((await contact()).stage, 'quotation');
  assert.equal((await t.api('post', `/conversations/${conv.id}/stage`).send({ stage: 'won', deal_value: 150000 })).body.stage, 'won');

  // Silent leads: 8 days with no reply → Lost; a reply later → Interested again.
  await t.api('post', `/conversations/${conv.id}/stage`).send({ stage: 'interested' });
  const old = new Date(Date.now() - 8 * 86400000).toISOString();
  await c.db('contacts').where({ id: (await contact()).id }).update({ stage_changed_at: old });
  await c.db('messages').where({ conversation_id: conv.id }).update({ created_at: old });
  assert.equal((await sales.loseSilentLeads()).lost >= 1, true);
  assert.equal((await contact()).stage, 'lost'); assert.equal((await contact()).stage_reason, 'auto_no_reply');
  await say('Sorry for the late reply, still interested');
  await waitFor(async () => (await contact()).stage === 'interested');

  // Turned off → nothing moves; only admins change the rules.
  const put = await t.api('put', '/sales-automation').send({ lost_days: 0, interest_words: false });
  assert.equal(put.status, 200); assert.equal(put.body.rules.lost_days, 0);
  await c.db('contacts').where({ id: (await contact()).id }).update({ stage_changed_at: old });
  await c.db('messages').where({ conversation_id: conv.id }).update({ created_at: old });
  await sales.loseSilentLeads();
  assert.equal((await contact()).stage, 'interested');

  // Another workspace can't mark this chat.
  const other = await newTenant('Other');
  assert.equal((await other.api('post', `/conversations/${conv.id}/stage`).send({ stage: 'won' })).status, 404);
});

test('sales pipeline: lead alerts go to the owner\'s own WhatsApp; their own phone is never a lead', async () => {
  const wa = await import('../src/services/whatsapp.js');
  const t = await newTenant('Alerts');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'e-sms.lk')).body.website;
  const num = (await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '5550001119999', waba_id: '7770001119999', access_token: 'tok', app_secret: SECRET })).body;
  const sayTo = (text, from) => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '5550001119999', display_phone_number: '94701390139' },
      contacts: [{ wa_id: from, profile: { name: 'Sunil' } }], messages: [{ from, id: `wamid.${crypto.randomUUID()}`, timestamp: '1765000000', type: 'text', text: { body: text } }] } }] }] });
    return c.request.post('/api/webhooks/whatsapp').set('content-type', 'application/json').set('x-hub-signature-256', `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`).send(raw);
  };

  assert.equal((await t.api('put', '/sales-automation').send({ wa_phone: '12' })).status, 400, 'a phone number needs the country code');
  assert.equal((await t.api('put', '/sales-automation').send({ wa_integration_id: 'not-mine' })).status, 400);
  const saved = await t.api('put', '/sales-automation').send({ wa_phone: '077 999 8888', wa_integration_id: num.id });
  assert.equal(saved.status, 200); assert.equal(saved.body.rules.wa_phone, '+94779998888', 'a local 07… number becomes +94…');

  assert.equal((await t.api('post', '/sales-automation/wa-test')).status, 200);
  assert.ok(wa.testOutbox.some((m) => m.body?.to === '94779998888' && /Test from/.test(m.body.text?.body)), 'test alert sent from the business number');

  // A customer asks the price → the owner gets a WhatsApp alert with a link to the chat.
  await sayTo('How much is the SMS package?', '94775552222');
  await waitFor(async () => wa.testOutbox.some((m) => m.body?.to === '94779998888' && /interested lead: Sunil/.test(m.body.text?.body || '')));

  // The owner's own phone writing to the business number is not turned into a lead.
  await sayTo('price list please', '94779998888');
  await new Promise((r) => setTimeout(r, 200));
  const own = await c.db('contacts').where({ org_id: t.org.id, phone: '+94779998888' }).first();
  assert.equal(own?.stage || 'new', 'new');

  // One-click alert template, used when the 24-hour window is closed.
  assert.equal((await t.api('post', '/sales-automation/wa-template')).status, 201);
  assert.ok(wa.testTemplates.some((x) => x.name === 'lead_alert' && x.category === 'UTILITY'));
  assert.equal((await t.api('get', '/sales-automation')).body.rules.wa_template, 'lead_alert');
});

test('campaign numbers: sort old chats into stages, move many at once, filter by service and stage', async () => {
  const t = await newTenant('Numbers'); await subscribe(t, 'business');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  const add = async (name, phone, body) => {
    const s = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({});
    await c.request.post(`/widget/v1/${site.widget_key}/identify`).set('x-visitor-token', s.body.visitor_token).send({ name, phone });
    await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', s.body.visitor_token).send({ body });
    return c.db('contacts').where({ org_id: t.org.id, phone }).first();
  };
  const a = await add('Asked', '+94771110001', 'how much is it?'); const b = await add('Greeted', '+94771110002', 'hello');
  assert.ok(a && b);
  await waitFor(async () => (await c.db('contacts').where({ id: a.id }).first()).stage === 'interested');
  await c.db('contacts').where({ id: a.id }).update({ stage: 'new' }); // an old lead from before the rules existed
  assert.deepEqual((await t.api('post', '/sales-automation/sort-old')).body, { interested: 1, quotation: 0 });
  const audience = async (f) => (await t.api('post', '/wa-campaigns/audience').send(f)).body.people;
  const hit = await audience({ website_ids: [site.id], stages: ['interested'] });
  assert.deepEqual(hit.map((p) => [p.id, p.website_id]), [[a.id, site.id]]);

  const other = await newTenant('NumbersOther');
  assert.equal((await other.api('post', '/contacts/bulk-stage').send({ ids: [b.id], stage: 'won' })).body.moved, 0, 'another workspace cannot move them');
  assert.equal((await t.api('post', '/contacts/bulk-stage').send({ ids: [a.id, b.id], stage: 'quotation' })).body.moved, 2);
  assert.equal((await audience({ stages: ['quotation'] })).length, 2);
});
