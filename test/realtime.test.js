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
  s.readyP = new Promise((r) => s.once('ready', r));
  s.on('connect', () => resolve(s));
  s.on('connect_error', (e) => { s.close(); reject(e); });
});
const waitFor = (sock, ev, ms = 3000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`timeout waiting for ${ev}`)), ms);
  sock.once(ev, (d) => { clearTimeout(t); resolve(d); });
});

test('realtime events never cross tenants', async () => {
  const a = await newTenant('RtA');
  const b = await newTenant('RtB');
  const siteA = (await addWebsite(a, 'A')).body.website;
  await addWebsite(b, 'B');

  const agentA = await connect('/agent', { token: a.token, org_id: a.org.id });
  const agentB = await connect('/agent', { token: b.token, org_id: b.org.id });
  // A cannot join B's room by naming B's org.
  await assert.rejects(connect('/agent', { token: a.token, org_id: b.org.id }), /forbidden/);

  const leakedToB = [];
  for (const ev of ['message', 'conversation:new', 'visitor:online']) agentB.on(ev, (d) => leakedToB.push([ev, d]));

  const sess = await c.request.post(`/widget/v1/${siteA.widget_key}/session`).send({});
  const visitor = await connect('/widget', { key: siteA.widget_key, token: sess.body.visitor_token });
  const ready = await visitor.readyP;
  assert.equal(ready.agents_online, true);

  const gotNew = waitFor(agentA, 'conversation:new');
  const ack = await new Promise((r) => visitor.emit('message', { body: 'Hello from A' }, r));
  assert.equal(ack.ok, true, JSON.stringify(ack));
  const conv = await gotNew;
  assert.equal(conv.org_id, a.org.id);

  // Agent reply reaches the visitor in real time.
  const toVisitor = waitFor(visitor, 'message');
  const r = await a.api('post', `/conversations/${ack.conversation_id}/messages`).send({ body: 'Hi, how can I help?' });
  assert.equal(r.status, 201);
  assert.equal((await toVisitor).body, 'Hi, how can I help?');

  // Invalid visitor token / wrong website key is refused.
  await assert.rejects(connect('/widget', { key: siteA.widget_key, token: 'nope' }), /unknown_visitor/);

  await new Promise((res) => setTimeout(res, 200));
  assert.deepEqual(leakedToB, [], 'tenant B received nothing from tenant A');
  for (const s of [agentA, agentB, visitor]) s.close();
});
