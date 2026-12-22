import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, teardown, newTenant, subscribe, addWebsite } from './helpers.js';

let c; let wa; let calls; let bus;
before(async () => {
  c = await setup();
  wa = await import('../src/services/whatsapp.js'); calls = await import('../src/services/wacalls.js'); ({ bus } = await import('../src/lib/bus.js'));
});
after(teardown);

const SECRET = 'call-secret-1';
const PHONE_ID = '5556667778889';
const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-lite\r\nm=audio 3480 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n';
const ANSWER = 'v=0\r\no=- 9 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=setup:active\r\n';
const callEvent = (call, { from = '94771112233', name = 'Nimal' } = {}) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'waba', changes: [{ field: 'calls', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: PHONE_ID, display_phone_number: '94701234567' },
    contacts: [{ wa_id: from, profile: { name } }], calls: [{ from, to: '94701234567', timestamp: '1766400000', direction: 'USER_INITIATED', ...call }] } }] }],
});
const post = (payload, secret = SECRET) => {
  const raw = JSON.stringify(payload);
  return c.request.post('/api/webhooks/whatsapp').set('content-type', 'application/json')
    .set('x-hub-signature-256', `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`).send(raw);
};

test('whatsapp calls: a customer calls, the dashboard rings, the first agent answers in the browser, the call is logged in the chat', async () => {
  const t = await newTenant('Calls');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'calls.lk')).body.website;
  const num = (await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: PHONE_ID, access_token: 'EAAG-call', app_secret: SECRET })).body;
  const events = []; const onCall = (e) => events.push(e); bus.on('wacall', onCall);

  // Calls on / off at Meta.
  wa.testOutbox.length = 0;
  const on = await t.api('put', `/whatsapp/${num.id}/calling`).send({ on: true });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.deepEqual(wa.testOutbox.find((r) => r.path === `/${PHONE_ID}/settings` && r.method === 'POST').body, { calling: { status: 'ENABLED', call_icon_visibility: 'DEFAULT', callback_permission_status: 'DISABLED' } });

  // A forged call event does nothing.
  assert.equal((await post(callEvent({ id: 'wacid.fake', event: 'connect', session: { sdp_type: 'offer', sdp: OFFER } }), 'wrong')).status, 403);
  assert.equal(await c.db('wa_calls').where({ id: 'wacid.fake' }).first(), undefined);

  // The customer calls: a chat for them, the call rings with the caller's offer.
  assert.equal((await post(callEvent({ id: 'wacid.1', event: 'connect', session: { sdp_type: 'offer', sdp: OFFER } }))).status, 200);
  await post(callEvent({ id: 'wacid.1', event: 'connect', session: { sdp_type: 'offer', sdp: OFFER } })); // Meta retries: rings once
  const ring = events.filter((e) => e.type === 'ringing');
  assert.equal(ring.length, 1); assert.equal(ring[0].orgId, t.org.id);
  assert.equal(ring[0].call.name, 'Nimal'); assert.equal(ring[0].call.phone, '+94771112233'); assert.equal(ring[0].call.offer_sdp, OFFER); assert.equal(ring[0].call.website, 'calls.lk');
  const conv = await c.db('conversations').where({ id: ring[0].call.conversation_id }).first();
  assert.equal(conv.channel, 'whatsapp'); assert.equal(conv.whatsapp_id, num.id);
  const now = await t.api('get', '/wa-calls/ringing');
  assert.deepEqual(now.body.calls.map((x) => x.id), ['wacid.1'], 'a dashboard opened now rings too');

  // The agent answers: pre_accept, then accept, with the browser's answer.
  wa.testOutbox.length = 0;
  assert.equal((await t.api('post', '/wa-calls/wacid.1/answer').send({ sdp: 'not sdp' })).status, 400);
  const ans = await t.api('post', '/wa-calls/wacid.1/answer').send({ sdp: ANSWER });
  assert.equal(ans.status, 200, JSON.stringify(ans.body)); assert.equal(ans.body.call.status, 'connected');
  assert.deepEqual(wa.testOutbox.map((r) => [r.path, r.body.action, r.body.call_id, r.body.session?.sdp_type, r.body.session?.sdp]),
    [[`/${PHONE_ID}/calls`, 'pre_accept', 'wacid.1', 'answer', ANSWER], [`/${PHONE_ID}/calls`, 'accept', 'wacid.1', 'answer', ANSWER]]);
  const again = await t.api('post', '/wa-calls/wacid.1/answer').send({ sdp: ANSWER });
  assert.equal(again.status, 409, 'a second agent cannot take the same call'); assert.match(again.body.error.message, /answered this call/);
  assert.ok(events.some((e) => e.type === 'answered' && e.call.id === 'wacid.1'), 'the other dashboards stop ringing');
  assert.equal((await c.db('conversations').where({ id: conv.id }).first()).assigned_user_id, t.user.id, 'who answered takes the chat');

  // The customer hangs up: the call's line in the chat, with the length.
  await post(callEvent({ id: 'wacid.1', event: 'terminate', status: 'COMPLETED', start_time: '1766400005', end_time: '1766400130', duration: 125 }));
  const done = await c.db('wa_calls').where({ id: 'wacid.1' }).first();
  assert.equal(done.status, 'ended'); assert.equal(done.duration, 125); assert.equal(done.offer_sdp, null, 'the offer is not kept');
  const log = await c.db('messages').where({ conversation_id: conv.id, sender_type: 'system' }).orderBy('created_at');
  assert.deepEqual(log.map((m) => m.body), [`📞 WhatsApp call · 2 min 5 s · answered by ${t.user.name}`]);
  assert.equal(wa.testOutbox.filter((r) => r.body?.type === 'text').length, 0, 'nothing is sent to the customer');

  // A call nobody answers: missed, on Need call.
  await post(callEvent({ id: 'wacid.2', event: 'connect', session: { sdp_type: 'offer', sdp: OFFER } }));
  await post(callEvent({ id: 'wacid.2', event: 'terminate', status: ['Completed'] }));
  assert.equal((await c.db('wa_calls').where({ id: 'wacid.2' }).first()).status, 'missed');
  assert.ok(await c.db('messages').where({ conversation_id: conv.id, body: '📵 Missed WhatsApp call' }).first());
  const need = (await t.api('get', '/calls')).body.calls;
  assert.equal(need[0].free_time, '📵 Missed WhatsApp call'); assert.equal(need[0].phone, '+94771112233');
  assert.equal((await t.api('post', '/wa-calls/wacid.2/answer').send({ sdp: ANSWER })).status, 409, 'an ended call cannot be answered');

  // The agent hangs up a call: terminate at Meta.
  await post(callEvent({ id: 'wacid.3', event: 'connect', session: { sdp_type: 'offer', sdp: OFFER } }));
  await t.api('post', '/wa-calls/wacid.3/answer').send({ sdp: ANSWER });
  wa.testOutbox.length = 0;
  const hang = await t.api('post', '/wa-calls/wacid.3/hangup');
  assert.equal(hang.status, 200); assert.equal(hang.body.call.status, 'ended');
  assert.deepEqual(wa.testOutbox.map((r) => r.body.action), ['terminate']);
  await post(callEvent({ id: 'wacid.3', event: 'terminate', status: 'COMPLETED', duration: 40 })); // Meta's own end: the length, no second line
  assert.equal((await c.db('wa_calls').where({ id: 'wacid.3' }).first()).duration, 40);
  assert.equal((await c.db('messages').where({ conversation_id: conv.id }).where('body', 'like', '📞 WhatsApp call%')).length, 2);

  // A call whose end never arrives is missed after a while.
  await c.db('wa_calls').insert({ id: 'wacid.4', org_id: t.org.id, whatsapp_id: num.id, conversation_id: conv.id, status: 'ringing', direction: 'in', created_at: new Date(Date.now() - 300000).toISOString() });
  await calls.sweepStaleCalls();
  assert.equal((await c.db('wa_calls').where({ id: 'wacid.4' }).first()).status, 'missed');

  // A number shared with the WhatsApp Business app (calls not turned on here): calls ring on the phone; the dashboard only logs them.
  await t.api('put', `/whatsapp/${num.id}/calling`).send({ on: false });
  const before = events.length;
  await post(callEvent({ id: 'wacid.5', event: 'connect', session: { sdp_type: 'offer', sdp: OFFER } }));
  assert.equal(events.length, before, 'does not ring in the dashboard');
  assert.equal((await t.api('post', '/wa-calls/wacid.5/answer').send({ sdp: ANSWER })).status, 409);
  await post(callEvent({ id: 'wacid.5', event: 'terminate', status: 'COMPLETED', duration: 75 }));
  assert.ok(await c.db('messages').where({ conversation_id: conv.id, body: '📞 WhatsApp call · 1 min 15 s · answered on the phone' }).first());
  await post(callEvent({ id: 'wacid.6', event: 'terminate', status: 'COMPLETED' })); // only the end arrives, nobody answered
  assert.equal((await c.db('wa_calls').where({ id: 'wacid.6' }).first()).status, 'missed');
  assert.equal((await c.db('messages').where({ conversation_id: conv.id, body: '📵 Missed WhatsApp call' })).length, 3, 'wacid.2, the stale wacid.4 and wacid.6');

  // Other workspaces cannot see or answer these calls.
  const other = await newTenant('Other');
  assert.deepEqual((await other.api('get', '/wa-calls/ringing')).body.calls, []);
  assert.equal((await other.api('post', '/wa-calls/wacid.3/hangup')).status, 404);
  bus.off('wacall', onCall);
});
