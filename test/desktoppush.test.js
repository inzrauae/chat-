import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, teardown, newTenant } from './helpers.js';

let c; let notify; let config;
before(async () => {
  c = await setup();
  notify = await import('../src/services/notifications.js');
  ({ config } = await import('../src/config.js'));
  const wp = await import('web-push');
  const keys = (wp.default || wp).generateVAPIDKeys();
  Object.assign(config.webPush, { publicKey: keys.publicKey, privateKey: keys.privateKey, subject: 'mailto:test@example.test' });
});
after(teardown);

// A real-looking browser subscription whose push address does not answer, so each delivery is attempted and logged as failed.
const browserSub = () => {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  return { endpoint: `https://127.0.0.1:9/push/${crypto.randomUUID()}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
};
const attempts = async (userId) => (await c.db('push_delivery_logs').where({ user_id: userId })).length;
const waitFor = async (fn) => { for (let i = 0; i < 150; i++) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 20)); } return false; };

test('desktop push: bell notifications go to the person\'s devices, respecting their settings; devices can be listed and removed', async () => {
  const t = await newTenant('Push');
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
  assert.equal((await t.api('post', '/push/subscriptions').set('user-agent', ua).send(browserSub())).status, 201);
  assert.equal((await t.api('post', '/push/subscriptions').set('user-agent', ua.replace('Chrome/140.0', 'Chrome/140.0 Edg/140.0')).send(browserSub())).status, 201);

  const devices = (await t.api('get', '/push/devices')).body.devices;
  assert.deepEqual(devices.map((d) => d.name).sort(), ['Chrome on Windows', 'Edge on Windows']);
  assert.ok(devices.every((d) => d.endpoint_tail && !d.endpoint), 'full push address is not exposed');

  // A follow-up reminder reaches both devices.
  await notify.notifyUser(t.user.id, t.org.id, 'task_due', { title: '⏰ Follow-up: call Kasun', body: 'call Kasun', action_url: '/app#/tasks' });
  assert.ok(await waitFor(async () => (await attempts(t.user.id)) === 2), 'tried both devices');

  // Turned off in settings → not sent. Types that are bell-only (welcome) are never pushed.
  assert.equal((await t.api('patch', '/push/preferences').send({ task_due: false })).body.preferences.task_due, false);
  await notify.notifyUser(t.user.id, t.org.id, 'task_due', { title: 'x', body: 'x' });
  await notify.notifyUser(t.user.id, t.org.id, 'welcome', { title: 'Welcome', body: 'x' });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await attempts(t.user.id), 2);
  const prefs = (await t.api('get', '/push/preferences')).body.preferences;
  assert.equal(prefs.chat_assigned, true, 'new settings default to on');

  // Another person in another workspace cannot remove this person's device.
  const other = await newTenant('Other');
  assert.equal((await other.api('delete', `/push/devices/${devices[0].id}`)).status, 400);
  assert.equal((await t.api('delete', `/push/devices/${devices[0].id}`)).status, 200);
  assert.equal((await t.api('get', '/push/devices')).body.devices.length, 1);
});
