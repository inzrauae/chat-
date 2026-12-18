import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newTenant, addWebsite } from './helpers.js';

let c; let meet; const calls = []; let refreshFails = false;
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
before(async () => {
  c = await setup(); meet = await import('../src/services/googlemeet.js');
  meet.http.fetch = async (url, o) => {
    calls.push({ url, body: o.body, auth: o.headers.authorization });
    if (url.endsWith('/token')) {
      if (refreshFails && o.body.includes('grant_type=refresh_token')) return reply(400, { error: 'invalid_grant' });
      return reply(200, { access_token: 'at-1', expires_in: refreshFails === null ? 1 : 3600, refresh_token: 'rt-secret', scope: meet.SCOPE });
    }
    if (url.includes('/v2/spaces')) return reply(200, { name: 'spaces/x', meetingUri: 'https://meet.google.com/abc-defg-hij' });
    return reply(200, {});
  };
});
after(teardown);

test('google meet: save keys, connect by OAuth, send a link from a chat, reconnect alert', async () => {
  const t = await newTenant('Meet'); const other = await newTenant('MeetOther');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  const s = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({});
  const m = await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', s.body.visitor_token).send({ body: 'Can we have a call?' });
  const send = (who = t) => who.api('post', `/conversations/${m.body.conversation_id}/meet`);
  assert.equal((await send()).status, 400, 'not connected yet');

  assert.equal((await t.api('put', '/google-meet').send({ client_id: 'wrong', client_secret: 'x' })).status, 400);
  const saved = await t.api('put', '/google-meet').send({ client_id: '123-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-topsecret' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body)); assert.equal(saved.body.has_secret, true);
  assert.ok(!JSON.stringify(saved.body).includes('topsecret'));
  const row = () => c.db('integrations').where({ org_id: t.org.id, type: 'google_meet' }).first();
  assert.ok(!(await row()).config.includes('topsecret'), 'secret is encrypted');
  assert.ok(!(await t.api('get', '/integrations')).body.items.some((i) => i.type === 'google_meet'));

  const url = new URL((await t.api('post', '/google-meet/connect')).body.url);
  assert.equal(url.searchParams.get('scope'), meet.SCOPE); assert.equal(url.searchParams.get('access_type'), 'offline');
  const state = url.searchParams.get('state');
  assert.equal(await meet.finishConnect(other.user, { state, code: 'c' }), false, 'someone else cannot finish it');
  assert.equal(await meet.finishConnect(t.user, { state: `${state}x`, code: 'c' }), false);
  assert.equal(await meet.finishConnect(t.user, { state, code: 'c' }), true);
  assert.equal(await meet.finishConnect(t.user, { state, code: 'c' }), false, 'state works once');
  assert.equal((await t.api('get', '/google-meet')).body.connected, true);
  assert.ok(!(await row()).config.includes('rt-secret'));

  const r = await send();
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.url, 'https://meet.google.com/abc-defg-hij');
  const msg = await c.db('messages').where({ conversation_id: m.body.conversation_id, sender_type: 'agent' }).first();
  assert.equal(msg.body, 'Join our Google Meet: https://meet.google.com/abc-defg-hij');
  const n = calls.length; assert.equal((await send(other)).status, 404); assert.equal(calls.length, n, 'no meeting is made for another workspace');

  // Scheduled: the customer gets the date and time, the agent a reminder 10 minutes before that opens the chat.
  const path = `/conversations/${m.body.conversation_id}/meet`;
  assert.match(meet.meetingTime(new Date('2026-12-21T09:30:00Z'), 'Asia/Colombo'), /^Monday, 21 December 2026 at 3:00 ?pm \(Sri Lanka time\)$/i);
  assert.equal((await t.api('post', path).send({ starts_at: new Date(Date.now() - 60000).toISOString() })).status, 400, 'not in the past');
  assert.equal((await t.api('post', path).send({ starts_at: new Date(Date.now() + 3600000).toISOString(), timezone: 'Mars/Base' })).status, 400);
  const at = new Date(Date.now() + 2 * 3600000);
  const sch = await t.api('post', path).send({ starts_at: at.toISOString(), timezone: 'Asia/Colombo' });
  assert.equal(sch.status, 201, JSON.stringify(sch.body));
  assert.match(sch.body.message.body, /^Our Google Meet is scheduled for .+Sri Lanka time\)\.\nJoin here: https:\/\/meet\.google\.com\/abc-defg-hij$/);
  const task = await c.db('tasks').where({ org_id: t.org.id }).first();
  assert.equal(at - new Date(task.due_at), 600000); assert.equal(task.conversation_id, m.body.conversation_id);
  await c.db('tasks').where({ id: task.id }).update({ due_at: new Date(Date.now() - 1000).toISOString() });
  await (await import('../src/services/crm.js')).sendDueReminders();
  assert.match((await c.db('notifications').where({ org_id: t.org.id, type: 'task_due' }).first()).payload, /#\/inbox\//);

  // Google access ended (token expired, refresh refused) → asks to reconnect and alerts the admins.
  await t.api('put', '/google-meet').send({ client_id: '123-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-new' });
  refreshFails = null; // tokens that expire at once
  const st2 = new URL((await t.api('post', '/google-meet/connect')).body.url).searchParams.get('state');
  await meet.finishConnect(t.user, { state: st2, code: 'c' });
  refreshFails = true;
  const bad = await send(); assert.equal(bad.status, 400); assert.match(bad.body.error.message, /Connect Google again/);
  assert.equal((await t.api('get', '/google-meet')).body.connected, false);
  assert.ok(await c.db('notifications').where({ org_id: t.org.id, type: 'connection_problem' }).first());
  assert.equal((await c.request.get('/api/google/callback?state=a.b&code=c')).headers.location, '/login');
  assert.equal((await t.api('delete', '/google-meet')).status, 200); assert.equal(await row(), undefined);
});
