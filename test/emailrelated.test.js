import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newTenant, subscribe } from './helpers.js';

let c; let mb;
before(async () => { c = await setup(); mb = await import('../src/services/emailinbox.js'); });
after(teardown);
const email = (o) => ({ headers: new Map(), from: { value: [{ address: o.from, name: o.name || '' }] }, subject: o.subject, text: o.text, messageId: o.messageId, attachments: [] });

test('incoming emails related to the business: ⭐ marked with the matched words, "related only" filter, the website\'s own email keywords', async () => {
  const t = await newTenant('Related');
  await subscribe(t, 'business');
  const add = await t.api('post', '/mailboxes').send({ email: 'contact@pos.example', password: 'secret-pass' });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  const box = await c.db('integrations').where({ id: add.body.id }).first();
  await mb.ingestEmail(box, email({ from: 'a@x.example', subject: 'Quotation please', text: 'What is the price of your POS for a pharmacy?', messageId: '<r1@x>' }));
  await mb.ingestEmail(box, email({ from: 'b@x.example', subject: 'Guest post offer for your blog', text: 'We write SEO articles.', messageId: '<r2@x>' }));
  await mb.ingestEmail(box, email({ from: 'c@x.example', subject: 'හෙලෝ', text: 'මිල කීයද?', messageId: '<r3@x>' }));

  const all = (await t.api('get', '/conversations?category=email')).body.conversations;
  const by = (from) => all.find((x) => x.visitor_email === from);
  assert.deepEqual(by('a@x.example').related, ['price', 'quotation']);
  assert.deepEqual(by('b@x.example').related, [], 'a guest post pitch is not related');
  assert.deepEqual(by('c@x.example').related, ['මිල']);

  // The website's own email keywords replace the defaults.
  await t.api('put', `/websites/${add.body.website_id}/widget`).send({ email_keywords: 'pos, pharmacy, මිල' });
  const again = (await t.api('get', '/conversations?category=email')).body.conversations;
  assert.deepEqual(again.find((x) => x.visitor_email === 'a@x.example').related, ['pos', 'pharmacy']);
  assert.deepEqual(again.find((x) => x.visitor_email === 'b@x.example').related, []);
  const rel = (await t.api('get', '/conversations?category=email&related=1')).body.conversations.map((x) => x.visitor_email).sort();
  assert.deepEqual(rel, ['a@x.example', 'c@x.example']);
});
