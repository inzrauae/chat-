import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, teardown, newTenant, addWebsite } from './helpers.js';

let c;
before(async () => { c = await setup(); });
after(teardown);

const pdf = Buffer.from('%PDF-1.4 test').toString('base64');
const decode = (code) => JSON.parse(Buffer.from(code.split('.')[1], 'base64url').toString());
/** Signs like the ERP does. */
function call(key, path, body, { time = Math.floor(Date.now() / 1000), secret = key.s, send } = {}) {
  const raw = JSON.stringify(body);
  const sig = crypto.createHmac('sha256', secret).update(`${time}\n${path}\n${crypto.createHash('sha256').update(raw).digest('hex')}`).digest('hex');
  return c.request.post(`/api/erp${path}`).set({ 'content-type': 'application/json', 'x-erp-id': key.i, 'x-erp-time': String(time), 'x-erp-signature': sig }).send(send || raw);
}
async function chatOf(t) {
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  const s = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({});
  const m = await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', s.body.visitor_token).send({ body: 'Hello' });
  await c.db('visitors').update({ name: 'Nimal Perera', phone: '+94771234567' }).where({ org_id: t.org.id });
  return m.body.conversation_id;
}
const stageOf = async (conv) => { const r = await c.db('conversations as v').join('contacts as k', 'k.id', 'v.contact_id').where('v.id', conv).first('k.stage', 'k.deal_value'); return r && [r.stage, Number(r.deal_value)]; };

test('erp: connect by code, open for a chat, PDF comes back to the right chat once, stage moves', async () => {
  const t = await newTenant('Erp'); const other = await newTenant('ErpOther');
  const conv = await chatOf(t); const otherConv = await chatOf(other);
  const link = (kind = 'quotation', who = t, id = conv) => who.api('post', `/conversations/${id}/erp-link`).send({ kind });
  assert.equal((await link()).status, 400, 'not connected yet');

  const { code } = (await t.api('post', '/erp/code')).body; const key = decode(code);
  const row = await c.db('integrations').where({ org_id: t.org.id, type: 'erp' }).first();
  assert.ok(!row.config.includes(key.s), 'secret is encrypted');
  assert.ok(!(await t.api('get', '/integrations')).body.items.some((i) => i.type === 'erp'));
  assert.equal((await link()).status, 400, 'still waiting for the ERP');
  assert.equal((await call(key, '/hello', { erp_url: 'http://evil.test' })).status, 400);
  assert.equal((await call(key, '/hello', { erp_url: 'https://erp.test/' })).status, 200);
  assert.deepEqual((await t.api('get', '/erp')).body.erp_url, 'https://erp.test');

  const url = new URL((await link()).body.url); const ticket = url.searchParams.get('t');
  assert.equal(url.origin + url.pathname, 'https://erp.test/chat-link/start');
  assert.ok(!url.href.includes('Nimal') && !url.href.includes('77123'), 'no customer details in the link');
  assert.equal((await link('quotation', other)).status, 404, "another workspace's chat");

  // Signature checks
  assert.equal((await call(key, '/customer', { ticket }, { secret: 'wrong' })).status, 401);
  assert.equal((await call(key, '/customer', { ticket }, { time: Math.floor(Date.now() / 1000) - 900 })).status, 401);
  assert.equal((await call(key, '/customer', { ticket }, { send: JSON.stringify({ ticket, x: 1 }) })).status, 401, 'changed body');
  assert.equal((await call(key, '/customer', { ticket: `${ticket.split('.')[0]}.00` })).status, 400);
  const cust = (await call(key, '/customer', { ticket })).body;
  assert.deepEqual(cust.customer, { name: 'Nimal Perera', phone: '+94771234567', email: '' }); assert.equal(cust.kind, 'quotation');

  // A ticket of one workspace is useless with another workspace's key
  const key2 = decode((await other.api('post', '/erp/code')).body.code);
  assert.equal((await call(key2, '/customer', { ticket })).status, 400);

  const doc = { ticket, send_id: 'quotation-7-abc', kind: 'quotation', number: 'QT-0007', amount: 125000, pdf };
  assert.equal((await call(key, '/documents', { ...doc, pdf: Buffer.from('<html>').toString('base64') })).status, 400, 'only real PDFs');
  const sent = await call(key, '/documents', doc);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const again = await call(key, '/documents', doc); assert.equal(again.body.duplicate, true);
  const msgs = await c.db('messages').where({ org_id: t.org.id, sender_type: 'agent' });
  assert.equal(msgs.length, 1, 'sent once'); assert.equal(msgs[0].conversation_id, conv); assert.equal(msgs[0].sender_id, t.user.id);
  assert.equal(msgs[0].body, 'Here is your quotation QT-0007. Total: Rs 125,000');
  const file = JSON.parse(msgs[0].attachments)[0]; assert.equal(file.name, 'Quotation-QT-0007.pdf');
  assert.equal((await c.request.get(file.url)).status, 200);
  assert.deepEqual(await stageOf(conv), ['quotation', 125000]);
  const notes = await c.db('messages').where({ conversation_id: conv, sender_type: 'system' });
  assert.equal(notes.filter((n) => /Quotation sent/.test(n.body)).length, 1, 'one stage note, not two'); assert.match(notes.at(-1).body, /125,000/);
  assert.equal((await c.db('messages').where({ org_id: other.org.id, sender_type: 'agent' })).length, 0); assert.ok(otherConv);

  // An unpaid invoice leaves the stage; an advance payment makes it Won; a later quotation doesn't undo Won.
  await call(key, '/documents', { ...doc, send_id: 'invoice-1-abc', kind: 'invoice', number: 'INV-1', amount: 130000, paid: 0 });
  assert.equal((await stageOf(conv))[0], 'quotation');
  await call(key, '/documents', { ...doc, send_id: 'invoice-2-abc', kind: 'invoice', number: 'INV-2', amount: 130000.5, paid: 50000 });
  assert.deepEqual(await stageOf(conv), ['won', 130000.5]);
  await call(key, '/documents', { ...doc, send_id: 'quotation-8-abc', number: 'QT-8' });
  assert.equal((await stageOf(conv))[0], 'won');

  // "Send request to ERP": signed call, internal note only, and its ticket brings the PDF back to this chat.
  const erp = await import('../src/services/erp.js'); const out = []; let answer = [200, { ok: true }];
  erp.http.fetch = async (u, o) => { out.push({ u, ...o }); return { ok: answer[0] < 400, status: answer[0], json: async () => answer[1] }; };
  const ask = (who = t) => who.api('post', `/conversations/${conv}/erp-request`).send({ kind: 'invoice', note: 'Two printers' });
  assert.equal((await ask()).status, 201); const o = out[0]; const sentReq = JSON.parse(o.body);
  assert.equal(o.u, 'https://erp.test/api/chat-link/requests'); assert.equal(sentReq.customer.name, 'Nimal Perera'); assert.equal(sentReq.note, 'Two printers');
  assert.equal(o.headers['x-chat-signature'], crypto.createHmac('sha256', key.s).update(`chat\n${o.headers['x-chat-time']}\n/requests\n${crypto.createHash('sha256').update(o.body).digest('hex')}`).digest('hex'));
  const noteRow = await c.db('messages').where({ conversation_id: conv }).whereLike('body', '%requested from the ERP%').first();
  assert.ok(noteRow.is_internal_note, 'the customer does not see it');
  assert.equal((await call(key, '/documents', { ...doc, ticket: sentReq.ticket, send_id: 'invoice-9-abc', kind: 'invoice', number: 'INV-9' })).status, 200);
  answer = [404, {}]; const old = await ask(); assert.equal(old.status, 400); assert.match(old.body.error.message, /needs an update/);
  assert.equal((await ask(other)).status, 404); assert.equal(out.length, 2);
  assert.equal((await c.db('messages').where({ conversation_id: conv }).whereLike('body', '%requested from the ERP%')).length, 1, 'no note when it failed');

  // Removed from the team, or a new code: old tickets and keys stop working.
  await c.db('memberships').where({ org_id: t.org.id, user_id: t.user.id }).update({ user_id: other.user.id });
  assert.equal((await call(key, '/customer', { ticket })).status, 403);
  await c.db('memberships').where({ org_id: t.org.id, user_id: other.user.id }).update({ user_id: t.user.id });
  await t.api('post', '/erp/code');
  assert.equal((await call(key, '/customer', { ticket })).status, 401);
  assert.equal((await t.api('get', '/erp')).body.connected, false);
});
