import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, teardown, newTenant, subscribe } from './helpers.js';

let c; let ses; let ec; let mb;
before(async () => {
  c = await setup();
  ses = await import('../src/services/ses.js'); ec = await import('../src/services/emailcampaigns.js'); mb = await import('../src/services/emailinbox.js');
});
after(teardown);

// A pretend Amazon SNS: signs messages with our own key; the "certificate" link returns its public key.
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const CERT = 'https://sns.ap-south-1.amazonaws.com/SimpleNotificationService-test.pem';
const TOPIC = 'arn:aws:sns:ap-south-1:123456789012:ses-feedback';
function snsMessage(fields, key = privateKey) {
  const m = { MessageId: crypto.randomUUID(), Timestamp: new Date().toISOString(), TopicArn: TOPIC, SignatureVersion: '2', SigningCertURL: CERT, ...fields };
  const keys = m.Type === 'Notification' ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'] : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  m.Signature = crypto.sign('sha256', Buffer.from(keys.filter((k) => m[k] !== undefined).map((k) => `${k}\n${m[k]}\n`).join('')), key).toString('base64');
  return m;
}
const fetched = [];
const post = (path, m) => c.request.post(path).set('content-type', 'text/plain; charset=UTF-8').send(JSON.stringify(m));

test('Amazon SES: the login is checked before saving and the password never returned; campaigns go through SES from the mailbox address; paused SES falls back to the mailbox', async () => {
  const t = await newTenant('SesMkt');
  await subscribe(t, 'business');
  assert.deepEqual((await t.api('get', '/email-ses')).body, { configured: false });
  assert.equal((await t.api('get', '/email-sending')).body.ses, false);

  assert.equal((await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'fail', password: 'x' })).status, 400, 'a login SES refuses is not saved');
  assert.equal((await t.api('put', '/email-ses').send({ region: 'mars', username: 'AKIAGOOD', password: 'smtp-secret-pw' })).status, 400, 'region checked');
  assert.equal((await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', password: 'smtp-secret-pw' })).status, 400, 'the verified domains are needed');
  assert.equal((await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', password: 'smtp-secret-pw', domains: 'not a domain!' })).status, 400);
  const saved = await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', password: 'smtp-secret-pw', config_set: 'campaigns', domains: 'POS.example, offers@pos.example' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.host, 'email-smtp.ap-south-1.amazonaws.com');
  assert.deepEqual(saved.body.domains, ['pos.example'], 'lower case, an address counts as its domain, no repeats');
  assert.match(saved.body.sns_url, /\/api\/webhooks\/ses\//);
  assert.ok(!JSON.stringify(saved.body).includes('smtp-secret') && !JSON.stringify(saved.body).includes('password_enc'), 'the password is never returned');
  assert.ok(!JSON.stringify((await t.api('get', '/integrations')).body).includes('email_ses'), 'not in the generic integrations list');
  assert.deepEqual((await t.api('get', '/email-sending')).body, { ses: true, region: 'ap-south-1', domains: ['pos.example'] });
  // Saving again without a password keeps the saved one.
  assert.equal((await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', config_set: 'campaigns' })).status, 200);

  const box = await t.api('post', '/mailboxes').send({ email: 'contact@pos.example', password: 'secret-pass', display_name: 'POSSystem.lk' });
  assert.equal(box.status, 201);
  for (const [name, email] of [['Kasun Perera', 'kasun@ses.example'], ['Nimal', 'nimal@ses.example']]) assert.equal((await t.api('post', '/contacts').send({ name, email, stage: 'interested' })).status, 201);

  ses.testOutbox.length = 0; mb.testOutbox.length = 0;
  assert.equal((await t.api('post', '/email-campaigns/test').send({ mailbox_id: box.body.id, subject: 'Hi {name}', body: 'Offer', to: 'me@pos.example' })).status, 200);
  assert.equal(ses.testOutbox.length, 1, 'the test email goes through SES too'); assert.equal(mb.testOutbox.length, 0);

  ses.testOutbox.length = 0;
  const camp = await t.api('post', '/email-campaigns').send({ mailbox_id: box.body.id, subject: 'Hi {name}', body: 'Hello {name}', per_hour: 1000, stages: ['interested'], start: true });
  assert.equal(camp.status, 201, JSON.stringify(camp.body));
  await ec.runEmailCampaignTick();
  assert.equal(ses.testOutbox.length, 2); assert.equal(mb.testOutbox.length, 0, 'not through the mailbox server');
  const kasun = ses.testOutbox.find((m) => m.to.address === 'kasun@ses.example');
  assert.equal(kasun.from.address, 'contact@pos.example', 'still from the mailbox address, so replies come back to it');
  assert.equal(kasun.headers['X-SES-CONFIGURATION-SET'], 'campaigns');
  assert.match(kasun.headers['List-Unsubscribe'], /\/unsubscribe\//);

  // A mailbox on a domain not verified in SES keeps sending from its own server (SES would refuse it).
  const other = await t.api('post', '/mailboxes').send({ email: 'hello@other.example', password: 'secret-pass' });
  assert.equal(other.status, 201);
  ses.testOutbox.length = 0; mb.testOutbox.length = 0;
  assert.equal((await t.api('post', '/email-campaigns/test').send({ mailbox_id: other.body.id, subject: 'Hi', body: 'Offer', to: 'me@pos.example' })).status, 200);
  assert.equal(mb.testOutbox.length, 1, 'through its own mailbox server'); assert.equal(ses.testOutbox.length, 0);

  // Paused: campaigns use the mailbox server again.
  assert.equal((await t.api('patch', '/email-ses').send({ is_active: false })).body.is_active, false);
  assert.equal((await t.api('get', '/email-sending')).body.ses, false);
  ses.testOutbox.length = 0; mb.testOutbox.length = 0;
  await t.api('post', '/email-campaigns/test').send({ mailbox_id: box.body.id, subject: 'Hi', body: 'Offer', to: 'me@pos.example' });
  assert.equal(mb.testOutbox.length, 1); assert.equal(ses.testOutbox.length, 0);
  assert.equal((await t.api('delete', '/email-ses')).status, 200);
  assert.equal((await t.api('get', '/email-ses')).body.configured, false);
});

test('Amazon SES: SNS subscription is confirmed once (signed, AWS links only); permanent bounces and complaints are never emailed again; forged or other-topic messages are refused', async () => {
  const t = await newTenant('SesSns');
  await subscribe(t, 'business');
  const s = (await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', password: 'pw', domains: 'ses.example' })).body;
  const path = new URL(s.sns_url).pathname;
  ses.http.fetch = async (url) => { fetched.push(url); return url === CERT ? { ok: true, text: async () => publicKey.export({ type: 'spki', format: 'pem' }) } : { ok: true, text: async () => '' }; };
  for (const [name, email] of [['Bounce Me', 'gone@ses.example'], ['Angry', 'angry@ses.example'], ['Full Box', 'full@ses.example']]) await t.api('post', '/contacts').send({ name, email, stage: 'new' });
  const optedOut = async () => (await c.db('contacts').where({ org_id: t.org.id, email_opt_out: true }).select('email')).map((r) => r.email).sort();

  assert.equal((await post('/api/webhooks/ses/nope.bad', snsMessage({ Type: 'SubscriptionConfirmation', Message: 'x', Token: 't', SubscribeURL: 'https://sns.ap-south-1.amazonaws.com/?Action=ConfirmSubscription' }))).status, 403, 'a forged webhook token');
  const evil = snsMessage({ Type: 'SubscriptionConfirmation', Message: 'x', Token: 't', SubscribeURL: 'https://evil.example/confirm' });
  assert.equal((await post(path, evil)).status, 403, 'only AWS subscription links are opened');
  const forged = snsMessage({ Type: 'SubscriptionConfirmation', Message: 'x', Token: 't', SubscribeURL: 'https://sns.ap-south-1.amazonaws.com/?Action=ConfirmSubscription' }, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey);
  assert.equal((await post(path, forged)).status, 403, 'a bad signature');
  assert.ok(!fetched.some((u) => u.includes('evil') || u.includes('ConfirmSubscription')));

  const sub = 'https://sns.ap-south-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc';
  assert.equal((await post(path, snsMessage({ Type: 'SubscriptionConfirmation', Message: 'You have chosen to subscribe', Token: 'abc', SubscribeURL: sub }))).status, 200);
  assert.ok(fetched.includes(sub), 'the subscription was confirmed');
  assert.equal((await t.api('get', '/email-ses')).body.topic_arn, TOPIC);

  const note = (n, extra = {}) => snsMessage({ Type: 'Notification', Message: JSON.stringify(n), ...extra });
  assert.equal((await post(path, note({ notificationType: 'Bounce', bounce: { bounceType: 'Transient', bouncedRecipients: [{ emailAddress: 'full@ses.example' }] } }))).status, 200);
  assert.deepEqual(await optedOut(), [], 'a full mailbox (transient) is tried again later');
  assert.equal((await post(path, note({ notificationType: 'Bounce', bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'GONE@ses.example' }] } }))).status, 200);
  assert.equal((await post(path, note({ eventType: 'Complaint', complaint: { complainedRecipients: [{ emailAddress: 'angry@ses.example' }] } }))).status, 200);
  assert.deepEqual(await optedOut(), ['angry@ses.example', 'gone@ses.example']);
  const after1 = (await t.api('get', '/email-ses')).body;
  assert.equal(after1.bounced_count, 1); assert.equal(after1.complaint_count, 1);

  const other = note({ notificationType: 'Complaint', complaint: { complainedRecipients: [{ emailAddress: 'full@ses.example' }] } }, { TopicArn: 'arn:aws:sns:ap-south-1:999999999999:other' });
  assert.equal((await post(path, other)).status, 403, 'another topic is refused');
  assert.deepEqual(await optedOut(), ['angry@ses.example', 'gone@ses.example']);
});

test('Campaign report: Amazon SES delivered / bounced per email, opens (image) and clicks (signed links with utm tags) are counted; a test email is not tracked', async () => {
  const t = await newTenant('SesTrack');
  await subscribe(t, 'business');
  const s = (await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', password: 'pw', domains: 'track.example' })).body;
  const path = new URL(s.sns_url).pathname;
  ses.http.fetch = async (url) => (url === CERT ? { ok: true, text: async () => publicKey.export({ type: 'spki', format: 'pem' }) } : { ok: true, text: async () => '' });
  assert.equal((await post(path, snsMessage({ Type: 'SubscriptionConfirmation', Message: 'x', Token: 'abc', SubscribeURL: 'https://sns.ap-south-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc' }))).status, 200);
  const box = (await t.api('post', '/mailboxes').send({ email: 'offers@track.example', password: 'secret-pass' })).body;
  for (const [name, email] of [['Ann', 'ann@shop.example'], ['Bob', 'bob@shop.example']]) await t.api('post', '/contacts').send({ name, email, stage: 'interested' });

  ses.testOutbox.length = 0;
  await t.api('post', '/email-campaigns/test').send({ mailbox_id: box.id, subject: 'Hi', body: 'See https://shop.example/pos', to: 'me@track.example' });
  assert.ok(!ses.testOutbox[0].html.includes('/e/o/') && !ses.testOutbox[0].html.includes('/e/c/'), 'the test email is not tracked');

  ses.testOutbox.length = 0;
  const camp = (await t.api('post', '/email-campaigns').send({ name: 'Year End Offer', mailbox_id: box.id, subject: 'Hi {name}', body: 'Our offer: https://shop.example/pos?x=1', stages: ['interested'], start: true })).body;
  await ec.runEmailCampaignTick();
  assert.equal(ses.testOutbox.length, 2);
  const ann = ses.testOutbox.find((m) => m.to.address === 'ann@shop.example');
  const click = ann.html.match(/href="([^"]*\/e\/c\/[^"]+)"/)[1].replace(/&amp;/g, '&');
  const open = ann.html.match(/src="([^"]*\/e\/o\/[^"]+)"/)[1];
  assert.match(ann.html, /href="[^"]*\/unsubscribe\//, 'the unsubscribe link is not rewritten');
  assert.match(ann.text, /https:\/\/shop\.example\/pos\?x=1&utm_source=email&utm_medium=email&utm_campaign=year-end-offer/, 'text links get utm tags');

  // Opened (twice) and clicked: the click goes on to the website with the utm tags.
  for (let i = 0; i < 2; i++) { const r = await c.request.get(new URL(open).pathname); assert.equal(r.status, 200); assert.match(r.headers['content-type'], /image\/gif/); }
  const u = new URL(click);
  const go = await c.request.get(u.pathname + u.search);
  assert.equal(go.status, 302); assert.equal(go.headers.location, 'https://shop.example/pos?x=1&utm_source=email&utm_medium=email&utm_campaign=year-end-offer');
  const evil = await c.request.get(`${u.pathname}?u=${encodeURIComponent('https://evil.example/')}`);
  assert.equal(evil.status, 400, 'the signed link cannot be pointed elsewhere');
  assert.equal((await c.request.get('/e/o/nope.bad.gif')).status, 200, 'a bad image link still gets the image, counts nothing');

  // Amazon SES reports: Ann delivered, Bob bounced (matched by SES's message id).
  const rows = await c.db('email_campaign_recipients').where({ campaign_id: camp.id });
  const id = (e) => rows.find((r) => r.email === e).ses_message_id;
  assert.ok(id('ann@shop.example') && id('bob@shop.example'), 'the SES message id is kept');
  const note = (n) => snsMessage({ Type: 'Notification', Message: JSON.stringify(n) });
  assert.equal((await post(path, note({ notificationType: 'Delivery', mail: { messageId: id('ann@shop.example') }, delivery: { timestamp: '2026-12-24T01:00:00.000Z' } }))).status, 200);
  assert.equal((await post(path, note({ notificationType: 'Bounce', mail: { messageId: id('bob@shop.example') }, bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'bob@shop.example', diagnosticCode: '550 5.1.1 user unknown' }] } }))).status, 200);

  const rep = (await t.api('get', `/email-campaigns/${camp.id}`)).body;
  assert.deepEqual(rep.tracking, { delivered: 1, bounced: 1, complained: 0, opened: 1, clicked: 1 });
  const a = rep.recipients.find((r) => r.email === 'ann@shop.example'); const b = rep.recipients.find((r) => r.email === 'bob@shop.example');
  assert.equal(a.open_count, 2, 'two opens (the click after them is not another open)'); assert.equal(a.click_count, 1); assert.equal(a.delivered_at, '2026-12-24T01:00:00.000Z'); assert.equal(a.via_ses, true);
  assert.equal(b.bounce_type, 'permanent'); assert.match(b.bounce_reason, /user unknown/); assert.equal(b.opened_at, null);
  assert.ok(!('ses_message_id' in a), 'SES ids stay on the server');
});

test('Lead autopilot campaign: while Amazon SES is in the sandbox it waits (tries again later) instead of stopping; an ordinary campaign pauses', async () => {
  const t = await newTenant('SesSandbox');
  await subscribe(t, 'business');
  await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', password: 'pw', domains: 'sand.example' });
  const box = (await t.api('post', '/mailboxes').send({ email: 'offers@sand.example', password: 'secret-pass' })).body;
  await t.api('post', '/contacts').send({ name: 'Shop', email: 'shop@sandbox.example', stage: 'interested' });
  const mk = async () => (await t.api('post', '/email-campaigns').send({ mailbox_id: box.id, subject: 'Hi', body: 'Offer', stages: ['interested'], start: true })).body;
  const auto = await mk(); const plain = await mk();
  await c.db('email_campaigns').where({ id: auto.id }).update({ autopilot_id: 'ap-test' });
  ec._clearHolds(); await ec.runEmailCampaignTick();
  const a = await c.db('email_campaigns').where({ id: auto.id }).first(); const p = await c.db('email_campaigns').where({ id: plain.id }).first();
  assert.equal(a.status, 'sending', 'the autopilot keeps going'); assert.match(a.last_error, /^Waiting: .*production access/);
  assert.equal((await c.db('email_campaign_recipients').where({ campaign_id: auto.id }).first()).status, 'queued', 'the business is tried again later, not failed');
  assert.equal(p.status, 'paused'); assert.match(p.last_error, /^Paused: /);
});
