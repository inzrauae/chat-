import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { teardown, setup, newTenant, addWebsite } from './helpers.js';

process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'al-uploads-'));
let c;
before(async () => { c = await setup(); });
after(async () => { await teardown(); fs.rmSync(process.env.UPLOAD_DIR, { recursive: true, force: true }); });

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

test('photos and files: visitor and agent upload, send, download; fakes and foreign files are refused', async () => {
  const t = await newTenant('Files');
  const other = await newTenant('Other');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  const W = `/widget/v1/${site.widget_key}`;
  const tok = (await c.request.post(`${W}/session`).send({ url: 'https://possystem.lk/' })).body.visitor_token;

  // Visitor sends a photo with no text.
  const up = await c.request.post(`${W}/files`).set('x-visitor-token', tok).set('content-type', 'application/octet-stream').set('x-file-name', encodeURIComponent('error screen.png')).send(PNG);
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.body.file.type, 'image/png');
  const sent = await c.request.post(`${W}/messages`).set('x-visitor-token', tok).send({ attachments: [{ id: up.body.file.id }] });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.message.attachments[0].name, 'error screen.png');
  const conv = await c.db('conversations').where({ id: sent.body.conversation_id }).first();
  assert.match(conv.subject, /error screen\.png/);

  // Anyone with the link can open it (unguessable id); it can never run as a page.
  const dl = await c.request.get(sent.body.message.attachments[0].url);
  assert.equal(dl.status, 200); assert.equal(dl.headers['content-type'], 'image/png'); assert.match(dl.headers['content-security-policy'], /sandbox/);
  assert.equal((await c.request.get('/files/doesnotexist1234567/x.png')).status, 404);

  // A web page renamed to .png, and unsupported types, are refused.
  assert.equal((await c.request.post(`${W}/files`).set('x-visitor-token', tok).set('content-type', 'application/octet-stream').set('x-file-name', 'evil.png').send(Buffer.from('<html><script>alert(1)</script>'))).status, 400);
  assert.equal((await c.request.post(`${W}/files`).set('x-visitor-token', tok).set('content-type', 'application/octet-stream').set('x-file-name', 'page.html').send(Buffer.from('<html>'))).status, 400);

  // Agent sends a PDF quotation.
  const pdf = await c.request.post(`/api/orgs/${t.org.id}/files`).set('Authorization', `Bearer ${t.token}`).set('content-type', 'application/octet-stream').set('x-file-name', 'Quotation.pdf').send(Buffer.from('%PDF-1.4 test'));
  assert.equal(pdf.status, 201, JSON.stringify(pdf.body));
  const am = await t.api('post', `/conversations/${conv.id}/messages`).send({ body: 'Here is your quotation', attachments: [{ id: pdf.body.file.id }] });
  assert.equal(am.status, 201, JSON.stringify(am.body));
  assert.equal(am.body.message.attachments[0].type, 'application/pdf');

  // Another workspace cannot attach this workspace's files.
  const otherSite = (await addWebsite(other, 'other.lk')).body.website;
  const otok = (await c.request.post(`/widget/v1/${otherSite.widget_key}/session`).send({})).body.visitor_token;
  assert.equal((await c.request.post(`/widget/v1/${otherSite.widget_key}/messages`).set('x-visitor-token', otok).send({ body: 'x', attachments: [{ id: up.body.file.id }] })).status, 400);
});

test('sales pipeline: leads keep their traffic source; won sales are reported per source; follow-up reminders', async () => {
  const t = await newTenant('Pipeline');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  const W = `/widget/v1/${site.widget_key}`;
  const tok = (await c.request.post(`${W}/session`).send({ url: 'https://possystem.lk/?gclid=1', referrer: 'https://www.google.com/' })).body.visitor_token;
  assert.equal((await c.request.post(`${W}/identify`).set('x-visitor-token', tok).send({ name: 'Nimal', phone: '0771234567' })).status, 200);
  const contact = await c.db('contacts').where({ org_id: t.org.id, name: 'Nimal' }).first();
  assert.equal(contact.source, 'google_ads'); assert.equal(contact.stage, 'new');

  assert.equal((await t.api('patch', `/contacts/${contact.id}`).send({ stage: 'won', deal_value: 125000 })).status, 200);
  const p = await t.api('get', '/pipeline?days=30');
  assert.equal(p.status, 200);
  assert.equal(p.body.stages.won.total, 1);
  assert.deepEqual(p.body.report.google_ads, { leads: 1, won: 1, won_value: 125000, lost: 0, open: 0 });
  assert.ok((await c.db('contacts').where({ id: contact.id }).first()).won_at);

  // Follow-up due in the past: the reminder goes to the agent once.
  const task = await t.api('post', '/tasks').send({ title: 'Call about installation', due_at: new Date(Date.now() - 60000).toISOString(), contact_id: contact.id });
  assert.equal(task.status, 201, JSON.stringify(task.body));
  const list = await t.api('get', '/tasks');
  assert.equal(list.body.due, 1); assert.equal(list.body.tasks[0].contact_name, 'Nimal');
  const crm = await import('../src/services/crm.js');
  assert.equal(await crm.sendDueReminders(), 1);
  assert.equal(await crm.sendDueReminders(), 0, 'reminded only once');
  const n = await c.db('notifications').where({ type: 'task_due' });
  assert.equal(n.length, 1);
  assert.equal((await t.api('patch', `/tasks/${task.body.task.id}`).send({ done: true })).status, 200);
  assert.equal((await t.api('get', '/tasks')).body.due, 0);
});

test('facebook audience export: leads who did not buy, in Meta customer-list format; won customers on their own', async () => {
  const t = await newTenant('FbAud');
  const { db } = await import('../src/db/index.js');
  const base = { org_id: t.org.id, tags: '[]', attributes: '{}', created_at: new Date().toISOString() };
  await db('contacts').insert([
    { ...base, id: 'fa1', name: 'Nimal Perera', phone: '0771234567', email: 'Nimal@Example.com', stage: 'interested' },
    { ...base, id: 'fa2', name: 'Kamal', phone: '+94 71 555 4444', email: null, stage: 'lost' },
    { ...base, id: 'fa3', name: 'Sunil "Bro", Silva', phone: '0712223333', email: null, stage: 'won' },
    { ...base, id: 'fa4', name: 'No contact', phone: null, email: null, stage: 'new' },
  ]);
  const r = await t.as('get', `/api/orgs/${t.org.id}/facebook-audience.csv`);
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /text\/csv/);
  assert.equal(r.headers['x-audience-size'], '2');
  assert.deepEqual(r.text.trim().split('\n'), ['email,phone,fn,ln,country', 'nimal@example.com,94771234567,nimal,perera,LK', ',94715554444,kamal,,LK']);
  const won = await t.as('get', `/api/orgs/${t.org.id}/facebook-audience.csv?stages=won`);
  assert.equal(won.text.trim().split('\n')[1], ',94712223333,sunil,"""bro"", silva",LK', 'names with quotes and commas are escaped');
  // One website: first came from it (contacts.website_id), or chatted / visited there.
  const s1 = (await addWebsite(t, 'POS', 'https://possystem.lk')).body.website.id;
  const s2 = 'fbaud-sms'; // a second website straight in the database (the plan allows one)
  await db('websites').insert({ ...(await db('websites').where({ id: s1 }).first()), id: s2, name: 'SMS', url: 'https://e-sms.lk', widget_key: 'fbaud-sms-key' });
  await db('contacts').where({ id: 'fa1' }).update({ website_id: s1 });
  await db('visitors').insert({ id: 'fv2', org_id: t.org.id, website_id: s2, contact_id: 'fa2', token_hash: 'fbaud-v2', created_at: new Date().toISOString() });
  const pos = await t.as('get', `/api/orgs/${t.org.id}/facebook-audience.csv?website_id=${s1}`);
  assert.deepEqual(pos.text.trim().split('\n').slice(1), ['nimal@example.com,94771234567,nimal,perera,LK']);
  assert.match(pos.headers['content-disposition'], /facebook-audience-pos-/);
  const sms = await t.as('get', `/api/orgs/${t.org.id}/facebook-audience.csv?website_id=${s2}&count=1`);
  assert.deepEqual(sms.body, { size: 1 });
  assert.equal((await t.as('get', `/api/orgs/${t.org.id}/facebook-audience.csv?website_id=nope`)).status, 404);
});
