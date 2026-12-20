import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, teardown, newTenant, subscribe, addWebsite } from './helpers.js';

let c; let wa; let chat;
before(async () => { c = await setup(); wa = await import('../src/services/whatsapp.js'); chat = await import('../src/services/chat.js'); });
after(teardown);

const waitFor = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timed out'); };
const SECRET = 'auto-secret';
const delivery = (pid, { from = '94771112222', text, name = 'Nimal' }) => ({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp',
  metadata: { phone_number_id: pid }, contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, id: `wamid.${crypto.randomUUID()}`, timestamp: '1765000000', type: 'text', text: { body: text } }] } }] }] });
const post = (payload) => { const raw = JSON.stringify(payload);
  return c.request.post('/api/webhooks/whatsapp').set('content-type', 'application/json').set('x-hub-signature-256', `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`).send(raw); };

test('price / details words: whole English words, Singlish and Sinhala', () => {
  const yes = ['What is the price?', 'send me details pls', 'How much for 1000 SMS', 'mila kiyada', 'ganan kiyada?', 'මිල කීයද', 'Can I get a sender ID with my business name', 'Packages?'];
  const no = ['Hello', 'I need a separate account', 'thank you', ''];
  for (const t of yes) assert.equal(chat.asksForDetails(t), true, t);
  for (const t of no) assert.equal(chat.asksForDetails(t), false, t);
  assert.equal(chat.asksForDetails('do you have a quote', 'quote, quotation'), true, 'a website can use its own words');
  assert.equal(chat.asksForDetails('what is the price', 'quote'), false, 'its own list replaces the default one');
});

test('automatic details reply on WhatsApp and the website chat: only when switched on, only on that website, once a day per customer', async () => {
  const t = await newTenant('AutoReply');
  await subscribe(t, 'business');
  const esms = (await addWebsite(t, 'e-sms.lk')).body.website;
  const other = (await addWebsite(t, 'possystem.lk')).body.website;
  const num = (await t.api('post', '/whatsapp').send({ website_id: esms.id, phone_number_id: '5550001112223', access_token: 'tok', app_secret: SECRET })).body;
  const msg = 'Hi {name}! You can send SMS from your own business name. Packages: Starter Rs 1,000…';

  // Off: nothing is sent.
  await post(delivery('5550001112223', { text: 'price?' }));
  assert.equal(await c.db('messages').where({ sender_type: 'bot' }).where('body', 'like', '%Starter%').first(), undefined);

  const save = await t.api('put', `/websites/${esms.id}/widget`).send({ auto_reply_on: true, auto_reply_message: msg });
  assert.equal(save.status, 200, JSON.stringify(save.body));

  // WhatsApp: a price question → the reply in the chat and on the customer's WhatsApp.
  const before = wa.testOutbox.length;
  await post(delivery('5550001112223', { text: 'Can I get your package details?' }));
  const reply = await waitFor(() => c.db('messages').where({ sender_type: 'bot', body: msg.replace('{name}', 'Nimal') }).first());
  const conv = await c.db('conversations').where({ id: reply.conversation_id }).first();
  assert.equal(conv.whatsapp_id, num.id);
  const sent = await waitFor(() => wa.testOutbox.slice(before).find((r) => r.path === '/5550001112223/messages' && r.body?.text?.body?.includes('Starter')));
  assert.equal(sent.body.to, '94771112222');

  // Asking again the same day: not repeated. A message without the words: nothing.
  await post(delivery('5550001112223', { text: 'how much?' }));
  await post(delivery('5550001112223', { text: 'ok thanks' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await c.db('messages').where({ conversation_id: conv.id, sender_type: 'bot' })).length, 1, 'once a day per customer');

  // Website chat on e-sms.lk: the reply appears as a bot message.
  const s = await c.request.post(`/widget/v1/${esms.widget_key}/session`).send({ url: 'https://e-sms.lk/' });
  const w = await c.request.post(`/widget/v1/${esms.widget_key}/messages`).set('x-visitor-token', s.body.visitor_token).send({ body: 'What are your prices?' });
  assert.equal(w.status, 201);
  const wc = await c.db('conversations').where({ website_id: esms.id }).whereNull('whatsapp_id').first();
  const bots = await c.db('messages').where({ conversation_id: wc.id, sender_type: 'bot' });
  assert.ok(bots.some((m) => m.body.includes('Starter')), 'reply in the website chat');

  // Another website without it switched on: no reply.
  const s2 = await c.request.post(`/widget/v1/${other.widget_key}/session`).send({ url: 'https://possystem.lk/' });
  const w2 = await c.request.post(`/widget/v1/${other.widget_key}/messages`).set('x-visitor-token', s2.body.visitor_token).send({ body: 'What are your prices?' });
  assert.equal(w2.status, 201);
  const wc2 = await c.db('conversations').where({ website_id: other.id }).first();
  assert.ok(wc2);
  assert.ok(!(await c.db('messages').where({ conversation_id: wc2.id, sender_type: 'bot' })).some((m) => m.body.includes('Starter')));
});
