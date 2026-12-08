import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { teardown, setup, newTenant, addWebsite } from './helpers.js';
import * as email from '../src/services/email.js';

// Minimal SMTP server (like a cPanel mailbox): accepts AUTH PLAIN/LOGIN for one account, records every message.
const received = [];
const USER = 'support@shop.test'; const PASS = 'mailbox-pass-123';
const smtp = net.createServer((sock) => {
  let data = null; let mail = {}; let authed = false; let loginStep = 0; let loginUser = '';
  const say = (s) => sock.write(`${s}\r\n`);
  say('220 mail.shop.test ESMTP ready');
  let buf = '';
  sock.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (data !== null) {
        if (line === '.') { received.push({ ...mail, raw: data.join('\n') }); data = null; mail = {}; say('250 OK queued'); } else data.push(line);
        continue;
      }
      const cmd = line.toUpperCase();
      if (loginStep === 1) { loginUser = Buffer.from(line, 'base64').toString(); loginStep = 2; say('334 UGFzc3dvcmQ6'); continue; }
      if (loginStep === 2) { loginStep = 0; authed = loginUser === USER && Buffer.from(line, 'base64').toString() === PASS; say(authed ? '235 OK' : '535 Authentication failed'); continue; }
      if (cmd.startsWith('EHLO') || cmd.startsWith('HELO')) { sock.write('250-mail.shop.test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n'); }
      else if (cmd.startsWith('AUTH PLAIN')) { const [, u, p] = Buffer.from(line.split(' ')[2] || '', 'base64').toString().split('\0'); authed = u === USER && p === PASS; say(authed ? '235 OK' : '535 Authentication failed'); }
      else if (cmd.startsWith('AUTH LOGIN')) { loginStep = 1; say('334 VXNlcm5hbWU6'); }
      else if (cmd.startsWith('MAIL FROM')) { if (!authed) say('530 Authentication required'); else { mail.from = line; say('250 OK'); } }
      else if (cmd.startsWith('RCPT TO')) { mail.to = line; say('250 OK'); }
      else if (cmd === 'DATA') { data = []; say('354 End with .'); }
      else if (cmd === 'QUIT') { say('221 Bye'); sock.end(); }
      else if (cmd === 'RSET' || cmd === 'NOOP') say('250 OK');
      else say('502 Not implemented');
    }
  });
  sock.on('error', () => {});
});

let c; let port;
before(async () => { c = await setup(); await new Promise((r) => smtp.listen(0, '127.0.0.1', r)); port = smtp.address().port; });
after(async () => { smtp.close(); await teardown(); });
const settle = async () => { await new Promise((r) => setTimeout(r, 60)); await email.emailIdle(); };
const decoded = (m) => m.raw.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, x) => String.fromCharCode(parseInt(x, 16)));

test('email: connect a cPanel-style mailbox, email replies to visitors who left, transcripts, no password leaks', async () => {
  const t = await newTenant('Mailer');
  const site = (await addWebsite(t, 'Shop', 'https://shop.test')).body.website;
  const settings = { host: '127.0.0.1', port, security: 'none', username: USER, from_email: USER, from_name: 'Shop Support', send_transcripts: true };

  // Wrong password → refused before saving, with a helpful message.
  const bad = await t.api('put', '/email-settings').send({ ...settings, password: 'wrong' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error.message, /username or password/);
  assert.equal((await t.api('get', '/email-settings')).body.configured, false);

  // Correct login → saved; the password is never returned (only "has_password").
  const ok = await t.api('put', '/email-settings').send({ ...settings, password: PASS });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.has_password, true);
  const got = await t.api('get', '/email-settings');
  assert.ok(!JSON.stringify(got.body).includes(PASS));
  assert.ok(!JSON.stringify(got.body).includes('password_enc'));
  const stored = await c.db('integrations').where({ org_id: t.org.id, type: 'email_smtp' }).first();
  assert.ok(!stored.config.includes(PASS)); // encrypted at rest
  assert.ok(!(await t.api('get', '/integrations')).body.items.some((i) => i.type === 'email_smtp')); // not in the generic list

  // Editing without a password keeps the saved one.
  assert.equal((await t.api('put', '/email-settings').send({ ...settings, from_name: 'Shop Team' })).status, 200);

  // Test email.
  assert.equal((await t.api('post', '/email-settings/test').send({ to: 'owner@shop.test' })).status, 200);
  assert.match(received.at(-1).to, /owner@shop\.test/);

  // A visitor (with email) chats, then leaves. Two quick agent replies → ONE email from the workspace mailbox.
  const s = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({ name: 'Nimal', email: 'nimal@customer.test' });
  const m = await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', s.body.visitor_token).send({ body: 'Do you deliver to Kandy?' });
  const convId = m.body.conversation_id;
  const before = received.length;
  await t.api('post', `/conversations/${convId}/messages`).send({ body: 'Yes, we deliver island-wide.' });
  await t.api('post', `/conversations/${convId}/messages`).send({ body: 'Delivery takes 2-3 days.' });
  await t.api('post', `/conversations/${convId}/messages`).send({ body: 'Internal: VIP', is_internal_note: true });
  await settle();
  const mails = received.slice(before).filter((x) => /nimal@customer\.test/.test(x.to));
  assert.equal(mails.length, 1);
  const body = decoded(mails[0]);
  assert.match(body, /From: "?Shop Team"? <support@shop\.test>/);
  assert.match(body, /island-wide/);
  assert.match(body, /2-3 days/);
  assert.ok(!body.includes('VIP')); // internal notes never emailed
  assert.match(body, /https:\/\/shop\.test/); // "Continue the chat" link

  // Nothing new → no duplicate email.
  const n = received.length;
  await email.emailPendingReplies(convId);
  assert.equal(received.length, n);

  // Resolve → transcript.
  await t.api('patch', `/conversations/${convId}`).send({ status: 'closed' });
  await settle();
  const tr = received.slice(n).find((x) => /nimal@customer\.test/.test(x.to));
  assert.ok(tr, 'transcript sent');
  assert.match(decoded(tr), /Your chat with Shop/);
  assert.match(decoded(tr), /Do you deliver to Kandy/);

  // Paused → nothing is sent.
  await t.api('patch', '/email-settings').send({ is_active: false });
  const n2 = received.length;
  await t.api('patch', `/conversations/${convId}`).send({ status: 'open' });
  await t.api('post', `/conversations/${convId}/messages`).send({ body: 'Anything else?' });
  await settle();
  assert.equal(received.length, n2);

  // Other workspaces cannot see or use it.
  const other = await newTenant('Other');
  assert.equal((await other.api('get', '/email-settings')).body.configured, false);
});
