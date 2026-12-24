import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, teardown, newTenant, subscribe, addWebsite } from './helpers.js';

let c;
before(async () => { c = await setup(); });
after(teardown);

const SECRET = 'echo-secret'; const PHONE_ID = '5550009998887';
const post = (field, value) => {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field, value: { messaging_product: 'whatsapp', metadata: { phone_number_id: PHONE_ID, display_phone_number: '94706358476' }, ...value } }] }] });
  return c.request.post('/api/webhooks/whatsapp').set('content-type', 'application/json').set('x-hub-signature-256', `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`).send(raw);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('WhatsApp Business app on the same number: replies sent from the phone appear in the chat and are not sent again', async () => {
  const t = await newTenant('Echo');
  await subscribe(t, 'business');
  const wa = await import('../src/services/whatsapp.js');
  const site = (await addWebsite(t, 'attendancesystem.lk')).body.website;
  assert.equal((await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: PHONE_ID, access_token: 'tok', app_secret: SECRET })).status, 201);
  // The customer writes; the team answers from the phone app.
  assert.equal((await post('messages', { contacts: [{ wa_id: '94771112222', profile: { name: 'Sunil' } }], messages: [{ from: '94771112222', id: 'wamid.in1', timestamp: '1766200000', type: 'text', text: { body: 'Attendance machine price?' } }] })).status, 200);
  wa.testOutbox.length = 0;
  const echo = { from: '94706358476', to: '94771112222', id: 'wamid.echo1', timestamp: '1766200060', type: 'text', text: { body: 'Rs 45,000 with installation' } };
  assert.equal((await post('smb_message_echoes', { message_echoes: [echo] })).status, 200);
  assert.equal((await post('smb_message_echoes', { message_echoes: [echo] })).status, 200); // Meta retries: once only
  await wait(150);
  const conv = await c.db('conversations').where({ org_id: t.org.id, channel: 'whatsapp' });
  assert.equal(conv.length, 1, 'the same chat');
  const msgs = await c.db('messages').where({ conversation_id: conv[0].id }).whereIn('sender_type', ['visitor', 'agent']).orderBy('created_at');
  assert.deepEqual(msgs.map((m) => [m.sender_type, m.body]), [['visitor', 'Attendance machine price?'], ['agent', 'Rs 45,000 with installation']]);
  assert.equal(msgs[1].sender_name, 'WhatsApp app');
  assert.equal(wa.testOutbox.filter((r) => r.path?.endsWith('/messages')).length, 0, 'not sent to the customer a second time');
  // The dashboard shows it as a reply.
  const view = await t.api('get', `/conversations/${conv[0].id}`);
  assert.ok(JSON.stringify(view.body).includes('Rs 45,000 with installation'));
  // A message the team starts from the phone to a new number opens a chat for it.
  await post('smb_message_echoes', { message_echoes: [{ from: '94706358476', to: '94773334444', id: 'wamid.echo2', timestamp: '1766200100', type: 'text', text: { body: 'Hello from Attendance System' } }] });
  await wait(100);
  assert.ok(await c.db('visitors').where({ org_id: t.org.id, phone: '+94773334444' }).first());
  assert.equal((await c.db('conversations').where({ org_id: t.org.id, channel: 'whatsapp' })).length, 2);
});

test('phone app messages: photos and voice with their file, edits, deletions, and a customer given only by WhatsApp id', async () => {
  const wa = await import('../src/services/whatsapp.js');
  const org = (await c.db('integrations').where({ type: 'whatsapp_cloud' }).first()).org_id;
  const byId = (id) => c.db('messages').where({ org_id: org, wa_message_id: id }).first();
  const echo = (id, x) => post('smb_message_echoes', { message_echoes: [{ from: '94706358476', to: '94771112222', id, timestamp: '1766200200', ...x }] });
  wa.testMedia.set('ph1', { mime: 'image/jpeg', buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]) });
  wa.testMedia.set('vo1', { mime: 'audio/ogg; codecs=opus', buffer: Buffer.from('OggS-voice') });
  await echo('wamid.p1', { type: 'image', image: { id: 'ph1', mime_type: 'image/jpeg', caption: 'Our machine' } });
  await echo('wamid.v1', { type: 'audio', audio: { id: 'vo1', mime_type: 'audio/ogg; codecs=opus' } });
  assert.equal((await byId('wamid.p1')).body, 'Our machine'); assert.equal(JSON.parse((await byId('wamid.p1')).attachments).length, 1);
  assert.equal(JSON.parse((await byId('wamid.v1')).attachments).length, 1);
  // Edited, then deleted: the same message changes, no new one.
  await echo('wamid.t1', { type: 'text', text: { body: 'Rs 4500' } });
  await echo('wamid.t1e', { type: 'edit', edit: { original_message_id: 'wamid.t1', message: { type: 'text', text: { body: 'Rs 45,000' } } } });
  assert.equal((await byId('wamid.t1')).body, 'Rs 45,000'); assert.equal(await byId('wamid.t1e'), undefined);
  await echo('wamid.t1r', { type: 'revoke', revoke: { original_message_id: 'wamid.t1' } });
  assert.equal((await byId('wamid.t1')).body, '🚫 Deleted on WhatsApp: Rs 45,000'); assert.equal(await byId('wamid.t1r'), undefined);
  // An edit of a message never seen here is added with its new text; a deletion of one is ignored.
  await echo('wamid.e2', { type: 'edit', edit: { original_message_id: 'wamid.old', message: { type: 'text', text: { body: 'Edited old one' } } } });
  assert.equal((await byId('wamid.e2')).body, 'Edited old one');
  await echo('wamid.r2', { type: 'revoke', revoke: { original_message_id: 'wamid.old2' } });
  assert.equal(await byId('wamid.r2'), undefined);
  // No phone number, only WhatsApp's id: found through the customer's own earlier message.
  await post('messages', { contacts: [{ wa_id: '94771112222', user_id: 'LK.123', profile: { name: 'Sunil' } }], messages: [{ from: '94771112222', id: 'wamid.in9', timestamp: '1766200300', type: 'text', text: { body: 'ok' } }] });
  await echo('wamid.u1', { to: undefined, to_user_id: 'LK.123', type: 'text', text: { body: 'By id' } });
  assert.equal((await byId('wamid.u1')).conversation_id, (await byId('wamid.in9')).conversation_id);
  assert.equal((await echo('wamid.u2', { to: undefined, to_user_id: 'LK.999', type: 'text', text: { body: 'Unknown' } })).status, 200);
  assert.equal(await byId('wamid.u2'), undefined);
});
