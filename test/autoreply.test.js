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

test('automatic details reply on WhatsApp and the website chat: only when switched on, only on that website, once ever per customer, never after the team has written', async () => {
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
  assert.equal((await c.db('messages').where({ conversation_id: conv.id, sender_type: 'bot' })).length, 1, 'not repeated');
  assert.equal(reply.sender_id, 'auto_reply');

  // Days later, in a new chat, with the reply text changed in the meantime: still not sent again to this customer.
  await c.db('messages').where({ id: reply.id }).update({ created_at: new Date(Date.now() - 3 * 86400000).toISOString() });
  await c.db('conversations').where({ id: conv.id }).update({ status: 'closed' });
  await t.api('put', `/websites/${esms.id}/widget`).send({ auto_reply_message: `${msg} (new prices)` });
  await post(delivery('5550001112223', { text: 'Hello! Can I get more info on this? price' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await c.db('messages').where({ sender_type: 'bot' }).where('body', 'like', '%new prices%')).length, 0, 'once ever per customer');

  // A customer the team already talks to (an agent reply in the chat history): no automatic reply.
  const kamal = '94775556666';
  await post(delivery('5550001112223', { from: kamal, name: 'Kamal', text: 'Hi' }));
  const kc = await waitFor(async () => (await c.db('visitors').where({ phone: `+${kamal}` }).first()) && c.db('conversations').where({ visitor_id: (await c.db('visitors').where({ phone: `+${kamal}` }).first()).id }).first());
  await c.db('messages').insert({ id: crypto.randomUUID(), org_id: t.org.id, conversation_id: kc.id, sender_type: 'agent', sender_name: 'WhatsApp app', body: 'Hi Kamal, how can we help?', attachments: '[]', is_internal_note: false, created_at: new Date().toISOString() });
  await post(delivery('5550001112223', { from: kamal, name: 'Kamal', text: 'What is the price?' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await c.db('messages').where({ conversation_id: kc.id, sender_type: 'bot' })).length, 0, 'the team already replied: no automatic reply');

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

test('WhatsApp language buttons: a new customer gets සිංහල / English / தமிழ், the reply comes in the chosen language; never for customers already in the chat history', async () => {
  const t = await newTenant('LangBot');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'langbot.lk')).body.website;
  await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '7770001112223', access_token: 'tok', app_secret: SECRET });
  const save = await t.api('put', `/websites/${site.id}/widget`).send({ auto_reply_on: true, wa_language_buttons: true,
    auto_reply_message: 'Hi {name}! EN prices', auto_reply_message_si: 'ආයුබෝවන් {name}! SI මිල', auto_reply_message_ta: 'வணக்கம் {name}! TA விலை' });
  assert.equal(save.status, 200, JSON.stringify(save.body));
  const PID = '7770001112223';
  const sentTo = (to, fn) => wa.testOutbox.find((r) => r.path === `/${PID}/messages` && r.body?.to === to && fn(r.body));
  const tap = (from, id, title) => ({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: PID },
    contacts: [{ wa_id: from, profile: { name: 'Sunil' } }], messages: [{ from, id: `wamid.${crypto.randomUUID()}`, timestamp: '1765000000', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title } } }] } }] }] });

  // 1. A new customer, any first message ("Hi"): the language buttons.
  await post(delivery(PID, { from: '94711000001', name: 'Sunil', text: 'Hi' }));
  const buttons = await waitFor(() => sentTo('94711000001', (b) => b.type === 'interactive'));
  assert.deepEqual(buttons.body.interactive.action.buttons.map((b) => b.reply.title), ['සිංහල', 'English', 'தமிழ்']);
  // Tapping සිංහල → the Sinhala reply on WhatsApp.
  await post(tap('94711000001', 'lang_si', 'සිංහල'));
  await waitFor(() => sentTo('94711000001', (b) => b.text?.body === 'ආයුබෝවන් Sunil! SI මිල'));
  // Asking for prices later: nothing more (already got the automatic reply).
  await post(delivery(PID, { from: '94711000001', name: 'Sunil', text: 'price?' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(wa.testOutbox.filter((r) => r.body?.to === '94711000001').length, 2);

  // 2. Typing the language works too: "Tamil".
  await post(delivery(PID, { from: '94711000002', name: '', text: 'Hello! Can I get more info on this?' }));
  await waitFor(() => sentTo('94711000002', (b) => b.type === 'interactive'));
  await post(delivery(PID, { from: '94711000002', name: '', text: 'Tamil' }));
  await waitFor(() => sentTo('94711000002', (b) => b.text?.body === 'வணக்கம்! TA விலை'));

  // 3. A customer already in the chat history (wrote before the bot was on): no buttons.
  await t.api('put', `/websites/${site.id}/widget`).send({ auto_reply_on: false });
  await post(delivery(PID, { from: '94711000003', name: 'Old', text: 'Hi' }));
  await t.api('put', `/websites/${site.id}/widget`).send({ auto_reply_on: true });
  await post(delivery(PID, { from: '94711000003', name: 'Old', text: 'price?' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(wa.testOutbox.filter((r) => r.body?.to === '94711000003').length, 0, 'already in the chat history: nothing automatic');

  // 4. A customer from before the number was connected (no history here): their first message is not a new enquiry → no buttons.
  await post(delivery(PID, { from: '94711000004', name: 'Danushka', text: 'Thank you for the update. Shall we proceed next step' }));
  await post(delivery(PID, { from: '94711000005', name: 'Kamal', text: 'Any update?' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(wa.testOutbox.filter((r) => ['94711000004', '94711000005'].includes(r.body?.to)).length, 0, 'an old customer gets no language question');
  assert.ok(await c.db('messages').where({ body: 'Any update?' }).first(), 'the message is still in the inbox for the team');
});

test('whatsapp: which first messages count as a new enquiry', async () => {
  const text = (body, extra = {}) => wa.looksLikeNewEnquiry({ type: 'text', text: { body }, ...extra }, body);
  for (const t of ['Hi', 'Hii', 'Good morning', 'Hello! Can I get more info on this?', "Hi, I'd like to know more about your POS system", 'ආයුබෝවන්! මට මේ ගැන වැඩිදුර තොරතුරු ලබා ගත හැකි ද?', 'Details please', 'price?']) assert.ok(text(t), t);
  for (const t of ['Thank you for the update. Shall we proceed next step', 'Any update?', 'Hello.. gentle reminder pls', 'Ok dannam', 'Meeting link eka ewanna puluwanda']) assert.ok(!text(t), t);
  assert.ok(!text('Hi', { context: { id: 'wamid.old', from: '94700000000' } }), 'a reply to an old message');
  assert.ok(!wa.looksLikeNewEnquiry({ type: 'image', image: { id: 'm1' } }, '📷 Photo'), 'a photo first');
  assert.ok(wa.looksLikeNewEnquiry({ type: 'text', referral: { source_type: 'ad' } }, 'Ok'), 'a click on a WhatsApp ad');
});
