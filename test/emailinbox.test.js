import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newTenant, subscribe } from './helpers.js';

let c; let mb; let inbox;
before(async () => { c = await setup(); mb = await import('../src/services/emailinbox.js'); });
after(teardown);

const headers = (o = {}) => new Map(Object.entries(o));
const email = (o) => ({ headers: headers(o.headers), from: { value: [{ address: o.from, name: o.name || '' }] }, subject: o.subject, text: o.text, messageId: o.messageId,
  inReplyTo: o.inReplyTo, references: o.references, attachments: o.attachments || [] });
const waitFor = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timed out'); };

test('email inbox: incoming email → conversation, agent reply is emailed threaded, customer reply joins the same conversation', async () => {
  const t = await newTenant('Mail');
  await subscribe(t, 'business');
  const add = await t.api('post', '/mailboxes').send({ email: 'Contact@Shop.example', password: 'secret-pass', display_name: 'Shop Support' });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  assert.equal(add.body.email, 'contact@shop.example');
  assert.equal(add.body.imap_host, 'mail.shop.example');
  assert.equal(add.body.smtp_port, 465);
  assert.equal(add.body.password_enc, undefined, 'password is never returned');
  assert.ok(add.body.website_id, 'a website is created for the mailbox domain');
  assert.equal((await t.api('post', '/mailboxes').send({ email: 'contact@shop.example', password: 'x' })).status, 400, 'no duplicates');
  inbox = await c.db('integrations').where({ id: add.body.id }).first();

  // 1. A customer emails the shop.
  const m1 = await mb.ingestEmail(inbox, email({ from: 'jane@customer.example', name: 'Jane', subject: 'Order 123', text: 'Where is my order?\n\nOn Mon, someone wrote:\n> old stuff', messageId: '<m1@customer.example>' }));
  assert.ok(m1);
  assert.equal(m1.body, 'Where is my order?', 'quoted history is removed');
  const conv = await c.db('conversations').where({ id: m1.conversation_id }).first();
  assert.equal(conv.channel, 'email');
  assert.equal(conv.subject, 'Order 123');
  assert.equal(conv.mailbox_id, inbox.id);
  const contact = await c.db('contacts').where({ org_id: t.org.id, email: 'jane@customer.example' }).first();
  assert.ok(contact, 'sender is saved as a CRM contact');
  assert.equal(await mb.ingestEmail(inbox, email({ from: 'jane@customer.example', subject: 'Order 123', text: 'dup', messageId: '<m1@customer.example>' })), null, 'same email is never imported twice');
  assert.equal(await mb.ingestEmail(inbox, email({ from: 'news@list.example', subject: 'Sale', text: 'x', messageId: '<n1@x>', headers: { 'list-unsubscribe': '<mailto:u@x>' } })), null, 'newsletters are skipped');

  // 2. An agent replies from the dashboard → sent from the mailbox, threaded.
  mb.testOutbox.length = 0;
  const reply = await t.api('post', `/conversations/${conv.id}/messages`).send({ body: 'It ships today!' });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  const sent = await waitFor(() => mb.testOutbox[0]);
  assert.equal(sent.from.address, 'contact@shop.example');
  assert.equal(sent.from.name, 'Shop Support');
  assert.equal(sent.subject, 'Re: Order 123');
  assert.equal(sent.inReplyTo, '<m1@customer.example>');
  assert.match(sent.text, /It ships today!/);
  assert.match(sent.text, /> Where is my order\?/);
  const stored = await waitFor(() => c.db('messages').where({ id: reply.body.message?.id || reply.body.id }).whereNotNull('email_message_id').first());
  assert.equal(stored.email_message_id, sent.messageId);

  // Internal notes are never emailed.
  mb.testOutbox.length = 0;
  await t.api('post', `/conversations/${conv.id}/messages`).send({ body: 'note', is_internal_note: true });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(mb.testOutbox.length, 0);

  // 3. The customer replies to our email, even after the chat was closed → same conversation, reopened.
  await c.db('conversations').where({ id: conv.id }).update({ status: 'closed' });
  const m2 = await mb.ingestEmail(inbox, email({ from: 'jane@customer.example', subject: 'Re: Order 123', text: 'Thanks!', messageId: '<m2@customer.example>', inReplyTo: sent.messageId }));
  assert.equal(m2.conversation_id, conv.id);
  assert.equal((await c.db('conversations').where({ id: conv.id }).first()).status, 'open');

  // Listing never exposes the password; agents cannot manage mailboxes.
  const list = await t.api('get', '/mailboxes');
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0].has_password, true);
  assert.ok(!JSON.stringify(list.body).includes('password_enc'));
});

test('email inbox: other workspaces cannot see or manage a mailbox', async () => {
  const other = await newTenant('Other');
  assert.equal((await other.api('patch', `/mailboxes/${inbox.id}`).send({ is_active: false })).status, 404);
  assert.equal((await other.api('delete', `/mailboxes/${inbox.id}`)).status, 404);
  assert.equal((await other.api('get', '/mailboxes')).body.items.length, 0);
});

test('email inbox: website contact-form emails (from no-reply, customer in Reply-To) become a chat with the customer', async () => {
  const t = await newTenant('Form');
  await subscribe(t, 'business');
  const add = await t.api('post', '/mailboxes').send({ email: 'contact@pos.example', password: 'secret-pass' });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  const box = await c.db('integrations').where({ id: add.body.id }).first();
  const form = (o) => ({ ...email(o), replyTo: o.replyTo ? { value: [o.replyTo] } : undefined });

  const m = await mb.ingestEmail(box, form({ from: 'no-reply@pos.example', subject: 'New Website Inquiry - Sandaruwan', text: 'Name: Sandaruwan\nI need a POS for my shop',
    messageId: '<f1@pos.example>', replyTo: { address: 'Sandaruwan@Gmail.example', name: 'Sandaruwan Basnayaka' } }));
  assert.ok(m, 'the inquiry is imported');
  const conv = await c.db('conversations').where({ id: m.conversation_id }).first();
  const visitor = await c.db('visitors').where({ id: conv.visitor_id }).first();
  assert.equal(visitor.email, 'sandaruwan@gmail.example', 'replies go to the customer, not to no-reply');
  assert.equal(visitor.name, 'Sandaruwan Basnayaka');

  assert.equal(await mb.ingestEmail(box, form({ from: 'no-reply@pos.example', subject: 'Password reset', text: 'x', messageId: '<f2@pos.example>' })), null,
    'no-reply mail without a Reply-To is still skipped');
  assert.equal(await mb.ingestEmail(box, form({ from: 'wordpress@pos.example', subject: 'Form', text: 'x', messageId: '<f3@pos.example>', replyTo: { address: 'bot@x.example' },
    headers: { 'auto-submitted': 'auto-generated' } })), null, 'auto-generated mail is still skipped');
});

test('email inbox: emails have their own list and never appear in the website-chat Inbox', async () => {
  const t = await newTenant('Split');
  await subscribe(t, 'business');
  const add = await t.api('post', '/mailboxes').send({ email: 'hello@split.example', password: 'secret-pass' });
  const box = await c.db('integrations').where({ id: add.body.id }).first();
  const m = await mb.ingestEmail(box, email({ from: 'amal@customer.example', subject: 'Quote', text: 'Price?', messageId: '<s1@customer.example>' }));
  const chat = await import('../src/services/chat.js');
  const website = await c.db('websites').where({ id: box.website_id }).first();
  const { visitor } = await chat.identifyVisitor(website, { name: 'Web Visitor' });
  const { conversation: web } = await chat.visitorMessage(website, visitor, { body: 'Hi from the website' });

  const inbox = (await t.api('get', '/conversations?exclude_channel=email')).body.conversations.map((x) => x.id);
  const emails = (await t.api('get', '/conversations?channel=email')).body.conversations.map((x) => x.id);
  assert.ok(inbox.includes(web.id) && !inbox.includes(m.conversation_id), 'Inbox: website chats only');
  assert.deepEqual(emails, [m.conversation_id], 'Email tab: emails only');
});

test('email page: emails can be listed per mailbox, with each mailbox\'s open emails on its tab', async () => {
  const t = await newTenant('Boxes');
  await subscribe(t, 'business');
  const a = (await t.api('post', '/mailboxes').send({ email: 'sales@boxes.example', password: 'secret-pass' })).body;
  const b = (await t.api('post', '/mailboxes').send({ email: 'info@boxes.example', password: 'secret-pass', display_name: 'Info' })).body;
  const ia = await c.db('integrations').where({ id: a.id }).first(); const ib = await c.db('integrations').where({ id: b.id }).first();
  await mb.ingestEmail(ia, email({ from: 'one@cust.example', subject: 'Price', text: 'Price?', messageId: '<bx1@c>' }));
  await mb.ingestEmail(ia, email({ from: 'two@cust.example', subject: 'Demo', text: 'Demo?', messageId: '<bx2@c>' }));
  await mb.ingestEmail(ib, email({ from: 'three@cust.example', subject: 'Invoice', text: 'Invoice?', messageId: '<bx3@c>' }));
  const all = await t.api('get', '/conversations?category=email&with_counts=1');
  assert.equal(all.body.conversations.length, 3);
  assert.deepEqual(all.body.mailboxes.map((m) => [m.email, m.open, m.display_name]), [['sales@boxes.example', 2, null], ['info@boxes.example', 1, 'Info']]);
  const onlyB = await t.api('get', `/conversations?category=email&with_counts=1&mailbox_id=${b.id}`);
  assert.deepEqual(onlyB.body.conversations.map((x) => x.subject), ['Invoice']);
  assert.equal((await t.api('get', '/conversations?category=whatsapp&with_counts=1')).body.mailboxes, undefined, 'mailbox tabs only on the email list');
});

test('email reply from a mailbox with a designed footer: the footer is right under the reply, above the quoted email, once', async () => {
  const t = await newTenant('Footer');
  await subscribe(t, 'business');
  const a = (await t.api('post', '/mailboxes').send({ email: 'contact@applantics.com', password: 'secret-pass' })).body;
  const row = await c.db('integrations').where({ id: a.id }).first();
  const m = await mb.ingestEmail(row, email({ from: 'jane@cust.example', name: 'Jane', subject: 'Price', text: 'What is the price?', messageId: '<ft1@c>' }));
  mb.testOutbox.length = 0;
  await t.api('post', `/conversations/${m.conversation_id}/messages`).send({ body: 'Hi Jane, it is Rs 10,000.' });
  const sent = await waitFor(() => mb.testOutbox[0]);
  const at = (s) => sent.html.indexOf(s);
  assert.equal(sent.html.split('<!-- applantics.com-footer -->').length - 1, 1, 'one footer');
  assert.ok(at('Rs 10,000') < at('applantics.com-footer') && at('applantics.com-footer') < at('wrote:'), 'reply, footer, then the quote');
  assert.ok(sent.text.indexOf('contact@applantics.com |') < sent.text.indexOf('> What is the price?'));
});
