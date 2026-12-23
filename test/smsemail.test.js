import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newTenant, subscribe } from './helpers.js';

let c; let sms; let ec; let mb;
before(async () => {
  c = await setup();
  sms = await import('../src/services/smscampaigns.js'); ec = await import('../src/services/emailcampaigns.js'); mb = await import('../src/services/emailinbox.js');
});
after(teardown);

/** A pretend e-SMS.lk API: records requests, answers like the real /api/v3. */
function fakeEsms({ credits = 5000, failBulk = null } = {}) {
  const calls = [];
  sms.http.fetch = async (url, opts) => {
    const path = url.replace(sms.API(), ''); const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ path, method: opts.method, auth: opts.headers.authorization, body });
    const ok = (data) => ({ ok: true, status: 200, json: async () => ({ status: 'success', data }) });
    if (opts.headers.authorization !== 'Bearer 7|good-token-123') return { ok: false, status: 401, json: async () => ({ message: 'Unauthenticated.' }) };
    if (path === '/me') return ok({ name: 'Buddhika', company: 'Applantics', email: 'a@applantics.com' });
    if (path === '/balance') return ok({ remaining_sms_unit: credits, rate: 0.65, currency: 'LKR' });
    if (path === '/senders') return ok([{ sender_id: 'APPLANTICS', status: 'Active', active: true }, { sender_id: 'NEWSHOP', status: 'Pending', active: false }]);
    if (path === '/sms/estimate') { const n = body.recipient ? body.recipient.split(',').length : 0; return ok({ segments: 1, encoding: 'plain', length: body.message.length, recipients: n, units: n, cost: n * 0.65 }); }
    if (path === '/sms/bulk') {
      if (failBulk) return { ok: false, status: 402, json: async () => ({ status: 'error', code: failBulk, message: 'Insufficient credits' }) };
      return ok({ uid: 'cmp_123', contacts: body.recipients.length, units: body.recipients.length, cost: body.recipients.length * 0.65 });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return calls;
}

test('SMS campaigns: connect e-SMS.lk (token checked, never returned), balance and senders, estimate, bulk send to the chosen pipeline stage', async () => {
  const t = await newTenant('Sms');
  await subscribe(t, 'business');
  const calls = fakeEsms();
  assert.deepEqual((await t.api('get', '/sms')).body.account, { connected: false });
  assert.equal((await t.api('put', '/sms/account').send({ token: 'wrong-token-xyz' })).status, 400, 'a token e-SMS.lk refuses is not saved');
  const con = await t.api('put', '/sms/account').send({ token: '7|good-token-123' });
  assert.equal(con.status, 200, JSON.stringify(con.body));
  assert.equal(con.body.account.balance, 5000);
  assert.deepEqual(con.body.account.senders.filter((s) => s.active).map((s) => s.sender_id), ['APPLANTICS']);
  assert.ok(!JSON.stringify(con.body).includes('good-token'), 'the token is never returned');
  assert.ok(!JSON.stringify((await t.api('get', '/integrations')).body).includes('token_enc'), 'not in the integrations list either');

  for (const [name, phone, stage] of [['Won One', '0771111111', 'won'], ['Lost One', '0772222222', 'lost'], ['Lost Two', '+94773333333', 'lost'], ['No Phone', null, 'lost']]) {
    const r = await t.api('post', '/contacts').send({ name, phone, stage }); assert.equal(r.status, 201);
  }
  const aud = await t.api('post', '/sms/audience').send({ stages: ['lost'] });
  assert.deepEqual(aud.body.people.map((p) => p.name).sort(), ['Lost One', 'Lost Two']);
  const est = await t.api('post', '/sms/estimate').send({ message: 'Come back! 20% off', stages: ['lost'] });
  assert.equal(est.body.units, 2);

  const lostTwo = aud.body.people.find((p) => p.name === 'Lost Two');
  const send = await t.api('post', '/sms/campaigns').send({ name: 'Win back', sender_id: 'APPLANTICS', message: 'Come back! 20% off', stages: ['lost'], exclude: [lostTwo.id] });
  assert.equal(send.status, 201, JSON.stringify(send.body));
  const bulk = calls.find((x) => x.path === '/sms/bulk');
  assert.deepEqual(bulk.body.recipients, ['94772222222'], 'only the ticked lost customer, with the country code');
  assert.equal(bulk.body.sender_id, 'APPLANTICS'); assert.equal(bulk.body.name, 'Win back');
  assert.equal(send.body.status, 'sent'); assert.equal(send.body.esms_uid, 'cmp_123');

  // Not enough credits: kept as failed, with e-SMS.lk's reason in words.
  fakeEsms({ failBulk: 'INSUFFICIENT_CREDITS' });
  const no = await t.api('post', '/sms/campaigns').send({ sender_id: 'APPLANTICS', message: 'Hi', stages: ['won'] });
  assert.equal(no.status, 400); assert.match(no.body.error.message, /Not enough SMS credits/);
  const list = (await t.api('get', '/sms')).body.items;
  assert.deepEqual(list.map((x) => x.status), ['failed', 'sent']);
});

test('email campaigns: from a connected mailbox, to the chosen stage, {name} filled, unsubscribe link works, paced per hour', async () => {
  const t = await newTenant('EmailMkt');
  await subscribe(t, 'business');
  const box = await t.api('post', '/mailboxes').send({ email: 'contact@pos.example', password: 'secret-pass', display_name: 'POSSystem.lk' });
  assert.equal(box.status, 201, JSON.stringify(box.body));
  for (const [name, email, stage] of [['Kasun Perera', 'kasun@x.example', 'interested'], ['Nimal', 'NIMAL@x.example', 'interested'], ['Won Guy', 'won@x.example', 'won'], ['Bad', 'not-an-email', 'interested']]) {
    assert.equal((await t.api('post', '/contacts').send({ name, ...(email.includes('@') ? { email } : {}), stage })).status, 201);
  }
  await c.db('contacts').where({ org_id: t.org.id, name: 'Bad' }).update({ email: 'not-an-email' });
  const list = (await t.api('get', '/email-campaigns')).body;
  assert.equal(list.mailboxes[0].email, 'contact@pos.example');
  assert.deepEqual((await t.api('post', '/email-campaigns/audience').send({ stages: ['interested'] })).body.people.map((p) => p.email).sort(), ['kasun@x.example', 'nimal@x.example']);

  mb.testOutbox.length = 0;
  const test1 = await t.api('post', '/email-campaigns/test').send({ mailbox_id: box.body.id, subject: 'Hi {name}', body: 'Offer', to: 'me@pos.example' });
  assert.equal(test1.status, 200, JSON.stringify(test1.body));
  assert.equal(mb.testOutbox[0].subject, '[TEST] Hi there');

  mb.testOutbox.length = 0;
  const camp = await t.api('post', '/email-campaigns').send({ name: 'Demo invite', mailbox_id: box.body.id, subject: 'Hi {name}, free demo', body: 'Hello {name},\n\nBook a *free demo*: https://possystem.lk', per_hour: 10, stages: ['interested'], start: true });
  assert.equal(camp.status, 201, JSON.stringify(camp.body));
  assert.equal(camp.body.status, 'sending'); assert.equal(camp.body.total_count, 2);
  await ec.runEmailCampaignTick();
  assert.equal(mb.testOutbox.length, 2);
  const kasun = mb.testOutbox.find((m) => m.to.address === 'kasun@x.example');
  assert.equal(kasun.subject, 'Hi Kasun, free demo');
  assert.equal(kasun.from.address, 'contact@pos.example'); assert.equal(kasun.from.name, 'POSSystem.lk');
  assert.match(kasun.html, /<b>free demo<\/b>/); assert.match(kasun.html, /href="[^"]*\/e\/c\/[^"]*\?u=https%3A%2F%2Fpossystem\.lk%2F%3Futm_source%3Demail/, 'the link is counted, then goes to the website with utm tags');
  const unsub = kasun.headers['List-Unsubscribe'].slice(1, -1);
  assert.ok(unsub.startsWith('http') && unsub.includes('/unsubscribe/'));
  await ec.runEmailCampaignTick();
  assert.equal((await t.api('get', `/email-campaigns/${camp.body.id}`)).body.status, 'done');

  // Unsubscribe: the page confirms, a forged link does not; the address is left out of later campaigns.
  const page = await c.request.get(new URL(unsub).pathname);
  assert.equal(page.status, 200); assert.match(page.text, /unsubscribed/);
  assert.equal((await c.request.get('/unsubscribe/abc.def')).status, 400);
  assert.deepEqual((await t.api('post', '/email-campaigns/audience').send({ stages: ['interested'] })).body.people.map((p) => p.email), ['nimal@x.example']);

  // Pace: with 10 per hour and 10 sent in the last hour, nothing more goes out until the hour passes.
  for (let i = 0; i < 12; i++) assert.equal((await t.api('post', '/contacts').send({ name: `P${i}`, email: `p${i}@x.example`, stage: 'won' })).status, 201);
  const big = await t.api('post', '/email-campaigns').send({ mailbox_id: box.body.id, subject: 'News', body: 'News', per_hour: 10, stages: ['won'], start: true });
  mb.testOutbox.length = 0;
  await ec.runEmailCampaignTick(); await ec.runEmailCampaignTick(); await ec.runEmailCampaignTick();
  assert.equal(mb.testOutbox.length, 10, 'no more than the hourly pace');
  const p = await t.api('post', `/email-campaigns/${big.body.id}/pause`);
  assert.equal(p.body.status, 'paused');

  // The hosting mail server's hourly limit (cPanel 550): nobody is marked failed; the campaign waits and carries on later.
  const lim = await t.api('post', '/email-campaigns').send({ mailbox_id: box.body.id, subject: 'Offer', body: 'Offer', per_hour: 100, stages: ['won'], start: true });
  mb.testOutbox.length = 0;
  let tries = 0;
  mb.testHooks.fail = () => (++tries > 3 ? Object.assign(new Error('Message failed: 550 Domain pos.example has exceeded the max emails per hour (3/3 (100%)) allowed.  Message discarded.'), { responseCode: 550 }) : null);
  await ec.runEmailCampaignTick();
  let got = (await t.api('get', `/email-campaigns/${lim.body.id}`)).body;
  assert.equal(mb.testOutbox.length, 3); assert.equal(got.status, 'sending'); assert.equal(got.failed_count, 0);
  assert.match(got.last_error, /sending limit/);
  await ec.runEmailCampaignTick();
  assert.equal(mb.testOutbox.length, 3, 'waits while held');
  mb.testHooks.fail = null; ec._clearHolds();
  await ec.runEmailCampaignTick(); await ec.runEmailCampaignTick(); await ec.runEmailCampaignTick();
  got = (await t.api('get', `/email-campaigns/${lim.body.id}`)).body;
  assert.ok(got.total_count > 3); assert.equal(mb.testOutbox.length, got.total_count); assert.equal(got.sent_count, got.total_count); assert.equal(got.status, 'done'); assert.equal(got.failed_count, 0); assert.equal(got.last_error, null);
});

test('email campaigns: a designed email (one of the ready designs) is sent as HTML, {name} filled and escaped, with unsubscribe and a text version', async () => {
  const fs = await import('node:fs');
  const t = await newTenant('Designed');
  await subscribe(t, 'business');
  const box = await t.api('post', '/mailboxes').send({ email: 'contact@possystem.lk', password: 'secret-pass', display_name: 'POSSystem.lk' });
  assert.equal((await t.api('post', '/contacts').send({ name: 'Kasun <b>Perera', email: 'kasun@d.example', stage: 'interested' })).status, 201);
  const html = fs.readFileSync(new URL('../public/email/designs/possystem.html', import.meta.url), 'utf8');
  const camp = await t.api('post', '/email-campaigns').send({ mailbox_id: box.body.id, subject: '{name}, run your shop from one screen', body: html, per_hour: 10, stages: ['interested'], start: true });
  assert.equal(camp.status, 201, JSON.stringify(camp.body));
  mb.testOutbox.length = 0;
  await ec.runEmailCampaignTick();
  const [m] = mb.testOutbox;
  assert.equal(m.subject, 'Kasun, run your shop from one screen');
  assert.match(m.html, /Hi Kasun, billing, stock/);
  assert.match(m.html, /Visit website &rarr;/);
  assert.match(m.html, /Unsubscribe<\/a><\/p>/, 'unsubscribe line');
  assert.equal((m.html.match(/<!-- possystem\.lk-footer -->/g) || []).length, 1, 'the mailbox footer, once');
  assert.ok(m.html.indexOf('Unsubscribe') < m.html.lastIndexOf('</body>'));
  assert.match(m.text, /WhatsApp \(https:\/\/wa\.me\/94772718001/);
  assert.doesNotMatch(m.text, /<td|<table/);
  assert.equal(ec.isHtml('Hello {name},\n\n<b>hi</b>'), false, 'a plain message with a tag in it stays plain');
});
