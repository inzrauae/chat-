import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newTenant, newUser, subscribe, addWebsite } from './helpers.js';

let c; let chat; let bus;
before(async () => { c = await setup(); chat = await import('../src/services/chat.js'); ({ bus } = await import('../src/lib/bus.js')); });
after(teardown);

test('notifications: a chat assigned to another agent gives that agent a live 🔔 notification', async () => {
  const t = await newTenant('Notify');
  await subscribe(t, 'business');
  const agent = await newUser('Agent Kamal');
  await c.db('memberships').insert({ id: `m-${Date.now()}`, org_id: t.org.id, user_id: agent.user.id, role: 'agent', status: 'active', created_at: new Date().toISOString() });

  const site = (await addWebsite(t, 'Shop', 'https://shop.example')).body.website;
  const website = await c.db('websites').where({ id: site.id }).first();
  const { visitor } = await chat.identifyVisitor(website, { name: 'Nimal' });
  const { conversation } = await chat.visitorMessage(website, visitor, { body: 'Hello' });

  const live = [];
  const onNote = (e) => live.push(e);
  bus.on('notification.created', onNote);
  try {
    const res = await t.api('patch', `/conversations/${conversation.id}`).send({ assigned_user_id: agent.user.id });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    for (let i = 0; i < 50 && !live.length; i++) await new Promise((r) => setTimeout(r, 20));
  } finally { bus.off('notification.created', onNote); }

  assert.equal(live.length, 1, 'one live notification');
  assert.equal(live[0].userId, agent.user.id, 'sent to the assigned agent only');
  assert.equal(live[0].notification.type, 'chat_assigned');
  assert.match(live[0].notification.title, /assigned a chat to you/);
  assert.match(live[0].notification.body, /Nimal/);
  const stored = await c.db('notifications').where({ user_id: agent.user.id, type: 'chat_assigned' }).first();
  assert.ok(stored, 'kept in the 🔔 list');

  // Taking a chat yourself is not a notification.
  live.length = 0; bus.on('notification.created', onNote);
  try { await t.api('patch', `/conversations/${conversation.id}`).send({ assigned_user_id: t.user.id }); await new Promise((r) => setTimeout(r, 100)); }
  finally { bus.off('notification.created', onNote); }
  assert.equal(live.length, 0);
});
