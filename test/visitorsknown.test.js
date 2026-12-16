import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { teardown, setup, newTenant, addWebsite } from './helpers.js';

let c; let server; let io; let base; let ioc;
before(async () => {
  c = await setup();
  const { attachRealtime } = await import('../src/realtime/socket.js');
  ioc = (await import('socket.io-client')).io;
  server = http.createServer(c.app);
  io = await attachRealtime(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { io.close(); await new Promise((r) => server.close(r)); await teardown(); });

const connect = (ns, auth) => new Promise((resolve, reject) => {
  const s = ioc(`${base}${ns}`, { auth, transports: ['websocket'], reconnection: false, forceNew: true });
  s.on('connect', () => resolve(s));
  s.on('connect_error', (e) => { s.close(); reject(e); });
});
const next = (sock, ev, ms = 3000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`timeout waiting for ${ev}`)), ms);
  sock.once(ev, (d) => { clearTimeout(t); resolve(d); });
});

test('visitors page: known customers show their details, past chats and a WhatsApp link; agents are alerted when they arrive', async () => {
  const t = await newTenant('Known');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  const agent = await connect('/agent', { token: t.token, org_id: t.org.id });

  // A known customer: shared name + phone and chatted before.
  const s1 = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({});
  const tok = s1.body.visitor_token;
  assert.equal((await c.request.post(`/widget/v1/${site.widget_key}/identify`).set('x-visitor-token', tok).send({ name: 'Ruwan', phone: '0771234567' })).status, 200);
  assert.equal((await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', tok).send({ body: 'Price of the POS?' })).status, 201);

  const online = next(agent, 'visitor:online');
  const known = await connect('/widget', { key: site.widget_key, token: tok });
  const ev = await online;
  assert.equal(ev.known, true); assert.equal(ev.name, 'Ruwan'); assert.equal(ev.first, true);

  // An anonymous visitor.
  const s2 = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({});
  const online2 = next(agent, 'visitor:online');
  const anon = await connect('/widget', { key: site.widget_key, token: s2.body.visitor_token });
  assert.equal((await online2).known, false);

  const r = await t.api('get', '/visitors');
  assert.equal(r.status, 200);
  assert.equal(r.body.visitors.length, 2);
  const [first, second] = r.body.visitors;
  assert.equal(first.name, 'Ruwan', 'known customers are listed first');
  assert.equal(first.known, true);
  assert.match(first.phone, /771234567/);
  assert.match(first.whatsapp_url, /^https:\/\/wa\.me\/\d+771234567$/);
  assert.equal(first.chats, 1); assert.ok(first.open_conversation_id); assert.ok(first.contact_id);
  assert.equal(second.known, false); assert.equal(second.whatsapp_url, null); assert.equal(second.chats, 0);

  // A second tab of the same customer is not announced as a new arrival.
  const again = next(agent, 'visitor:online');
  const tab2 = await connect('/widget', { key: site.widget_key, token: tok });
  assert.equal((await again).first, false);
  [known, anon, tab2, agent].forEach((s) => s.close());
});
