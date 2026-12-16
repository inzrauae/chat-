import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, teardown, newTenant, subscribe, addWebsite } from './helpers.js';

let c; let meta;
before(async () => { c = await setup(); meta = await import('../src/services/metamsg.js'); });
after(teardown);

const waitFor = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timed out'); };
const SECRET = 'fb-app-secret-123';
const messenger = (pageId, { from = 'psid-1', mid = `m_${crypto.randomUUID()}`, text = 'Hi from Messenger', extra = {} } = {}) => ({
  object: 'page', entry: [{ id: pageId, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: pageId }, timestamp: Date.now(), message: { mid, text, ...extra } }] }],
});
const instagram = (igId, { from = 'igsid-1', mid = `aWdf_${crypto.randomUUID()}`, text = 'Hi from Instagram' } = {}) => ({
  object: 'instagram', entry: [{ id: igId, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: igId }, timestamp: Date.now(), message: { mid, text } }] }],
});
const post = (payload, secret = SECRET) => {
  const raw = JSON.stringify(payload);
  return c.request.post('/api/webhooks/meta').set('content-type', 'application/json')
    .set('x-hub-signature-256', `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`).send(raw);
};

test('messenger + instagram: connect a Page, receive DMs in the inbox, agent replies go back on the same channel', async () => {
  const t = await newTenant('FB');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;

  assert.equal((await t.api('post', '/meta-pages').send({ website_id: site.id, page_id: 'abc', page_token: 'x', app_secret: SECRET })).status, 400, 'Page ID is digits only');
  const add = await t.api('post', '/meta-pages').send({ website_id: site.id, page_token: 'EAAG-page-token', app_secret: SECRET });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  assert.equal(add.body.page_id, '5550001112223', 'Page ID found from the Page token');
  assert.equal(add.body.page_name, 'Test Page');
  assert.equal(add.body.ig_username, 'test.shop', 'linked Instagram account found');
  assert.equal(add.body.page_token_enc, undefined, 'token is never returned');
  assert.equal(add.body.app_secret_enc, undefined, 'app secret is never returned');
  assert.ok(add.body.verify_token.startsWith('fb_'));
  assert.match(add.body.webhook_url, /\/api\/webhooks\/meta$/);
  assert.ok(meta.testOutbox.some((r) => r.path === '/5550001112223/subscribed_apps'), 'Page subscribed to the app');
  assert.equal((await t.api('post', '/meta-pages').send({ website_id: site.id, page_id: '5550001112223', page_token: 'x', app_secret: 'y' })).status, 400, 'no duplicates');
  const list = await t.api('get', '/meta-pages');
  assert.equal(list.body.items.length, 1); assert.equal(list.body.available, true);

  // Meta's webhook verification
  const ok = await c.request.get('/api/webhooks/meta').query({ 'hub.mode': 'subscribe', 'hub.verify_token': add.body.verify_token, 'hub.challenge': '777' });
  assert.equal(ok.status, 200); assert.equal(ok.text, '777');
  assert.equal((await c.request.get('/api/webhooks/meta').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '1' })).status, 403);

  // Forged deliveries are refused.
  assert.equal((await post(messenger('5550001112223'), 'wrong-secret')).status, 403);

  // Messenger DM → inbox conversation, customer named from their profile.
  const mid = 'm_first';
  assert.equal((await post(messenger('5550001112223', { mid }))).status, 200);
  const conv = await waitFor(() => c.db('conversations').where({ org_id: t.org.id, channel: 'messenger' }).first());
  assert.equal(conv.website_id, site.id);
  const visitor = await c.db('visitors').where({ id: conv.visitor_id }).first();
  assert.equal(visitor.name, 'Kasun Silva'); assert.equal(visitor.social_id, 'fb:psid-1');
  assert.equal((await post(messenger('5550001112223', { mid }))).status, 200);
  assert.equal((await c.db('messages').where({ conversation_id: conv.id })).length, 1, 'retried delivery is not duplicated');
  await post(messenger('5550001112223', { text: '', extra: { attachments: [{ type: 'image', payload: { url: 'https://cdn.example/p.jpg' } }] } }));
  await post(messenger('5550001112223', { text: 'echo', extra: { is_echo: true } }));
  const msgs = await c.db('messages').where({ conversation_id: conv.id }).orderBy('created_at');
  assert.equal(msgs.length, 2, 'echoes of our own messages are skipped');
  assert.match(msgs[1].body, /📷 Photo: https:\/\/cdn\.example\/p\.jpg/);

  // Agent reply is sent on Messenger; internal notes are not.
  meta.testOutbox.length = 0;
  const reply = await t.api('post', `/conversations/${conv.id}/messages`).send({ body: 'Hello Kasun, how can we help?' });
  assert.equal(reply.status, 201);
  const sent = await waitFor(() => meta.testOutbox.find((r) => r.path === '/5550001112223/messages'));
  assert.deepEqual(sent.body.recipient, { id: 'psid-1' }); assert.equal(sent.body.message.text, 'Hello Kasun, how can we help?');
  assert.ok((await waitFor(() => c.db('messages').where({ id: reply.body.message.id }).whereNotNull('meta_mid').first())).meta_mid.startsWith('m_test-'));
  await t.api('post', `/conversations/${conv.id}/messages`).send({ body: 'private', is_internal_note: true });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!meta.testOutbox.some((r) => r.body?.message?.text === 'private'));

  // Instagram DM → its own conversation with channel instagram.
  assert.equal((await post(instagram('17841400000000001'))).status, 200);
  const ig = await waitFor(() => c.db('conversations').where({ org_id: t.org.id, channel: 'instagram' }).first());
  assert.equal((await c.db('visitors').where({ id: ig.visitor_id }).first()).name, 'Nimali Perera');
  meta.testOutbox.length = 0;
  await t.api('post', `/conversations/${ig.id}/messages`).send({ body: 'x'.repeat(1500) });
  const parts = await waitFor(() => { const p = meta.testOutbox.filter((r) => r.path === '/5550001112223/messages'); return p.length === 2 ? p : null; });
  assert.ok(parts.every((p) => p.body.message.text.length <= 1000), 'long Instagram replies are split');

  // Turning Instagram off stops new Instagram messages; pausing stops everything.
  assert.equal((await t.api('put', `/meta-pages/${add.body.id}`).send({ instagram_enabled: false })).status, 200);
  await post(instagram('17841400000000001', { from: 'igsid-2' }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await c.db('conversations').where({ org_id: t.org.id, channel: 'instagram' })).length, 1);
  assert.equal((await t.api('delete', `/meta-pages/${add.body.id}`)).status, 200);
  assert.equal((await c.db('conversations').where({ id: conv.id }).first()).meta_id, null);
});

test('messenger: a reply after 24 hours explains why it was not sent', async () => {
  const t = await newTenant('FB24');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'e-sms.lk')).body.website;
  const add = await t.api('post', '/meta-pages').send({ website_id: site.id, page_id: '6660001112223', page_token: 'tok', app_secret: SECRET });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  await post(messenger('6660001112223', { from: 'expired-user' }));
  const conv = await waitFor(() => c.db('conversations').where({ org_id: t.org.id, channel: 'messenger' }).first());
  await t.api('post', `/conversations/${conv.id}/messages`).send({ body: 'Late reply' });
  const note = await waitFor(() => c.db('messages').where({ conversation_id: conv.id, sender_type: 'system' }).first());
  assert.match(note.body, /24 hours/); assert.ok(note.is_internal_note);
});

test('messenger: requires the Business plan', async () => {
  const t = await newTenant('FBplan');
  await subscribe(t, 'essential');
  const site = (await addWebsite(t, 'S')).body.website;
  assert.equal((await t.api('post', '/meta-pages').send({ website_id: site.id, page_token: 'x', app_secret: 'y' })).status, 402);
  assert.equal((await t.api('get', '/meta-pages')).body.available, false);
});

test('chunks splits long text on line breaks and spaces', () => {
  const out = meta.chunks(`${'a'.repeat(600)}\n${'b'.repeat(600)}`, 1000);
  assert.deepEqual(out.map((s) => s.length), [600, 600]);
  assert.ok(meta.chunks('x'.repeat(2500), 1000).every((s) => s.length <= 1000));
});
