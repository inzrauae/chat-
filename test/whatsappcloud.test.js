import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, teardown, newTenant, subscribe, addWebsite } from './helpers.js';

let c; let wa;
before(async () => { c = await setup(); wa = await import('../src/services/whatsapp.js'); });
after(teardown);

const waitFor = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timed out'); };
const SECRET = 'app-secret-123';
const delivery = (phoneNumberId, { from = '94771234567', id = `wamid.${crypto.randomUUID()}`, text = 'Hello', name = 'Kasun', type = 'text', extra = {} } = {}) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'waba', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId, display_phone_number: '94701390139' },
    contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, id, timestamp: '1765000000', type, ...(type === 'text' ? { text: { body: text } } : extra) }] } }] }],
});
const post = (payload, secret = SECRET) => {
  const raw = JSON.stringify(payload);
  return c.request.post('/api/webhooks/whatsapp').set('content-type', 'application/json')
    .set('x-hub-signature-256', `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`).send(raw);
};

test('whatsapp: connect a number, receive a message in the inbox, agent reply is sent on WhatsApp', async () => {
  const t = await newTenant('WA');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'e-sms.lk')).body.website;

  assert.equal((await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '+94 70 139 0139', access_token: 'tok', app_secret: SECRET })).status, 400, 'a phone number is not a Phone number ID');
  const add = await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '1112223334445', waba_id: '9998887776665', access_token: 'EAAG-token', app_secret: SECRET });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  assert.equal(add.body.display_phone, '+94 70 139 0139');
  assert.equal(add.body.access_token_enc, undefined, 'token is never returned');
  assert.equal(add.body.app_secret_enc, undefined, 'app secret is never returned');
  assert.ok(add.body.verify_token.startsWith('wa_'));
  assert.match(add.body.webhook_url, /\/api\/webhooks\/whatsapp$/);
  assert.ok(wa.testOutbox.some((r) => r.path === '/9998887776665/subscribed_apps'), 'business account is subscribed to the app');
  assert.equal((await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '1112223334445', access_token: 'x', app_secret: 'y' })).status, 400, 'no duplicates');

  // Meta's webhook verification
  const ok = await c.request.get('/api/webhooks/whatsapp').query({ 'hub.mode': 'subscribe', 'hub.verify_token': add.body.verify_token, 'hub.challenge': '12345' });
  assert.equal(ok.status, 200); assert.equal(ok.text, '12345');
  assert.equal((await c.request.get('/api/webhooks/whatsapp').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': '1' })).status, 403);

  // A forged delivery is refused and stores nothing.
  assert.equal((await post(delivery('1112223334445', { text: 'fake' }), 'wrong-secret')).status, 403);
  assert.equal(await c.db('messages').where({ body: 'fake' }).first(), undefined);

  // A customer writes on WhatsApp → conversation in the inbox + CRM contact.
  const wamid = 'wamid.first';
  assert.equal((await post(delivery('1112223334445', { id: wamid, text: 'Do you have SMS packages?' }))).status, 200);
  const m1 = await c.db('messages').where({ wa_message_id: wamid }).first();
  assert.ok(m1); assert.equal(m1.body, 'Do you have SMS packages?'); assert.equal(m1.sender_name, 'Kasun');
  const conv = await c.db('conversations').where({ id: m1.conversation_id }).first();
  assert.equal(conv.channel, 'whatsapp'); assert.equal(conv.website_id, site.id); assert.equal(conv.whatsapp_id, add.body.id);
  const visitor = await c.db('visitors').where({ id: conv.visitor_id }).first();
  assert.equal(visitor.phone, '+94771234567'); assert.equal(visitor.name, 'Kasun');
  assert.ok(await c.db('contacts').where({ org_id: t.org.id, phone: '+94771234567' }).first(), 'customer is saved as a CRM contact');
  const list = await t.api('get', '/conversations?exclude_channel=email');
  assert.ok(list.body.conversations.some((x) => x.id === conv.id), 'shows in the 💬 Inbox');

  // Meta retries the same delivery → not imported twice. Next message joins the same conversation.
  await post(delivery('1112223334445', { id: wamid, text: 'Do you have SMS packages?' }));
  await post(delivery('1112223334445', { text: 'Price?' }));
  assert.equal((await c.db('messages').where({ conversation_id: conv.id, sender_type: 'visitor' })).length, 2);

  // Photos and locations are shown as text.
  await post(delivery('1112223334445', { type: 'image', extra: { image: { id: 'm1', caption: 'My invoice', mime_type: 'image/jpeg' } } }));
  assert.ok(await c.db('messages').where({ conversation_id: conv.id }).where('body', 'like', 'My invoice%📷 Photo%').first());

  // A photo / file Meta lets us download is saved and shown in the chat as the file itself.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  wa.testMedia.set('m2', { mime: 'image/jpeg', buffer: jpeg });
  wa.testMedia.set('m3', { mime: 'application/pdf', buffer: Buffer.from('%PDF-1.4 test') });
  await post(delivery('1112223334445', { id: 'wamid.photo', type: 'image', extra: { image: { id: 'm2', caption: 'Payment slip', mime_type: 'image/jpeg' } } }));
  await post(delivery('1112223334445', { id: 'wamid.doc', type: 'document', extra: { document: { id: 'm3', filename: 'Quote.PDF', mime_type: 'application/pdf' } } }));
  await post(delivery('1112223334445', { id: 'wamid.photo2', type: 'image', extra: { image: { id: 'm2', mime_type: 'image/jpeg' } } }));
  const withFile = async (id) => { const r = await c.db('messages').where({ wa_message_id: id }).first(); return { ...r, attachments: JSON.parse(r.attachments) }; };
  const photo = await withFile('wamid.photo');
  assert.equal(photo.body, 'Payment slip', 'the caption only; the photo shows below it');
  assert.equal(photo.attachments.length, 1); assert.equal(photo.attachments[0].type, 'image/jpeg'); assert.equal(photo.attachments[0].name, 'photo.jpg');
  const img = await c.request.get(photo.attachments[0].url);
  assert.equal(img.status, 200); assert.deepEqual(Buffer.from(img.body), jpeg);
  const doc = await withFile('wamid.doc');
  assert.equal(doc.attachments[0].name, 'Quote.pdf'); assert.equal(doc.attachments[0].type, 'application/pdf');
  assert.equal((await withFile('wamid.photo2')).body, '📷 Photo');
  const listed = await t.api('get', `/conversations/${conv.id}`);
  assert.ok(JSON.stringify(listed.body).includes(photo.attachments[0].url), 'the dashboard gets the photo');

  // Agent replies from the dashboard → sent on WhatsApp to the customer.
  wa.testOutbox.length = 0;
  const reply = await t.api('post', `/conversations/${conv.id}/messages`).send({ body: 'Yes! Packages start at Rs. 1,000.' });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  const sent = await waitFor(() => wa.testOutbox.find((r) => r.path === '/1112223334445/messages'));
  assert.equal(sent.body.to, '94771234567'); assert.equal(sent.body.text.body, 'Yes! Packages start at Rs. 1,000.');
  assert.ok((await waitFor(() => c.db('messages').where({ id: reply.body.message.id }).whereNotNull('wa_message_id').first())).wa_message_id.startsWith('wamid.test-'));

  // Internal notes stay private.
  wa.testOutbox.length = 0;
  await t.api('post', `/conversations/${conv.id}/messages`).send({ body: 'note', is_internal_note: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(wa.testOutbox.length, 0);
});

test('whatsapp: after 24 hours the agent is told why the reply was not sent', async () => {
  const t = await newTenant('WA2');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '5556667778889', access_token: 'tok', app_secret: SECRET });
  await post(delivery('5556667778889', { from: '94000000000', text: 'Hi' })); // the test stub answers this number with error 131047
  const conv = await c.db('conversations').where({ org_id: t.org.id, channel: 'whatsapp' }).first();
  await t.api('post', `/conversations/${conv.id}/messages`).send({ body: 'Sorry for the delay' });
  const note = await waitFor(() => c.db('messages').where({ conversation_id: conv.id, is_internal_note: true }).first());
  assert.match(note.body, /24 hours/);
});

test('whatsapp: needs the WhatsApp plan feature', async () => {
  const t = await newTenant('WA3');
  await subscribe(t, 'essential');
  const site = (await addWebsite(t, 'x.lk')).body.website;
  assert.equal((await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '1231231231231', access_token: 'tok', app_secret: SECRET })).status, 402, 'plan upgrade required');
  assert.equal((await t.api('get', '/whatsapp')).body.available, false);
});

test('whatsapp: when the token stops working, admins get one "disconnected" notification', async () => {
  const t = await newTenant('WA4');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'e-sms.lk')).body.website;
  await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '7778889990001', access_token: 'tok', app_secret: SECRET });
  await post(delivery('7778889990001', { from: '94000000003', text: 'Hi' })); // the test stub answers this number with error 190 (bad token)
  const conv = await c.db('conversations').where({ org_id: t.org.id, channel: 'whatsapp' }).first();
  await t.api('post', `/conversations/${conv.id}/messages`).send({ body: 'Hello' });
  const n = await waitFor(() => c.db('notifications').where({ org_id: t.org.id, type: 'connection_problem' }).first());
  assert.match(JSON.parse(n.payload).title, /WhatsApp .* disconnected/);
  await t.api('post', `/conversations/${conv.id}/messages`).send({ body: 'Hello again' });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await c.db('notifications').where({ org_id: t.org.id, type: 'connection_problem' })).length, 1, 'not repeated while still broken');
});

test('whatsapp: a PDF or photo is sent as a real file with the text as caption; a link only when WhatsApp cannot take it', async () => {
  const { saveUpload } = await import('../src/services/files.js');
  const t = await newTenant('WA5');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'files.lk')).body.website;
  await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '3334445556667', access_token: 'tok', app_secret: SECRET });
  await post(delivery('3334445556667', { from: '94770000111', text: 'Quotation please' }));
  const conv = await c.db('conversations').where({ org_id: t.org.id, channel: 'whatsapp' }).first();
  const up = (name, buffer) => saveUpload(t.org.id, { type: 'agent', id: 'x' }, { name, buffer: Buffer.from(buffer) });
  const send = async (body, files) => {
    wa.testOutbox.length = 0;
    const r = await t.api('post', `/conversations/${conv.id}/messages`).send({ body, attachments: files.map((f) => f.id) });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    await waitFor(() => c.db('messages').where({ id: r.body.message.id }).whereNotNull('wa_message_id').first());
    return { uploads: wa.testOutbox.filter((x) => x.path === '/3334445556667/media'), sent: wa.testOutbox.filter((x) => x.path === '/3334445556667/messages').map((x) => x.body) };
  };
  const pdf = await up('Quotation-QT-0007.pdf', '%PDF-1.4 test');

  let r = await send('Here is your quotation', [pdf]);
  assert.equal(r.uploads.length, 1);
  const file = r.uploads[0].body.get('file');
  assert.equal(file.type, 'application/pdf'); assert.equal(await file.text(), '%PDF-1.4 test');
  assert.equal(r.sent.length, 1, 'one message, not a file and a link');
  assert.equal(r.sent[0].type, 'document'); assert.equal(r.sent[0].to, '94770000111');
  assert.deepEqual(r.sent[0].document, { id: 'media-Quotation-QT-0007.pdf', filename: 'Quotation-QT-0007.pdf', caption: 'Here is your quotation' });

  r = await send('', [await up('shop.png', [0x89, 0x50, 0x4e, 0x47, 1])]);
  assert.deepEqual(r.sent.map((x) => [x.type, x.image]), [['image', { id: 'media-shop.png' }]]);

  r = await send('x'.repeat(1500), [pdf]); // too long for a caption
  assert.deepEqual(r.sent.map((x) => x.type), ['text', 'document']); assert.equal(r.sent[1].document.caption, undefined);

  r = await send('Files', [await up('all.zip', 'PK')]);
  assert.deepEqual(r.sent.map((x) => x.type), ['text']); assert.match(r.sent[0].text.body, /all\.zip: http.*\/files\//);

  r = await send('Files', [await up('upload-fails.pdf', '%PDF-1')]);
  assert.deepEqual(r.sent.map((x) => x.type), ['text']); assert.match(r.sent[0].text.body, /upload-fails\.pdf: http/);
});
