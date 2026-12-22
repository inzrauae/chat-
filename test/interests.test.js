import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newTenant, subscribe, addWebsite } from './helpers.js';

let c;
before(async () => { c = await setup(); });
after(teardown);
const waitFor = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timed out'); };

test('pageKey: host and path, lower case, no www, query, hash or trailing slash', async () => {
  const { pageKey } = await import('../src/services/interests.js');
  assert.equal(pageKey('https://www.PosSystem.lk/Restaurant-POS/?utm_source=fb#top'), 'possystem.lk/restaurant-pos');
  assert.equal(pageKey('https://possystem.lk/'), 'possystem.lk');
  assert.equal(pageKey('https://possystem.lk/index.html'), 'possystem.lk');
  assert.equal(pageKey('http://localhost:3000/x'), null);
  assert.equal(pageKey('not a url'), null);
});

test('WhatsApp campaign audience by interest: pages they visited and words they used', async () => {
  const t = await newTenant('Interest');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'possystem.lk', 'https://possystem.lk')).body.website;
  const visitor = async (pages, phone, name, says) => {
    let tok;
    for (const [url, title] of pages) tok = (await c.request.post(`/widget/v1/${site.widget_key}/session`).set('x-visitor-token', tok || '').send({ token: tok, url, title })).body.visitor_token;
    await c.request.post(`/widget/v1/${site.widget_key}/identify`).set('x-visitor-token', tok).send({ name, phone });
    await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', tok).send({ body: says });
  };
  await visitor([['https://possystem.lk/restaurant-pos?utm_source=fb', 'Restaurant POS | POS System'], ['https://possystem.lk/pricing', 'Pricing']], '0771111111', 'Ruwan', 'Hi');
  await visitor([['https://possystem.lk/retail-pos', 'Retail POS | POS System']], '0772222222', 'Nimal', 'Do you have a pharmacy system?');
  await visitor([['https://possystem.lk/', 'POS System']], '0773333333', 'Kamal', 'Price for my RESTAURANT?');
  await waitFor(async () => (await c.db('visitor_pages').where({ org_id: t.org.id })).length >= 4);

  const aud = async (f) => (await t.api('post', '/wa-campaigns/audience').send(f)).body;
  const names = (r) => r.people.map((p) => p.name).sort();
  const all = await aud({});
  assert.equal(all.count, 3);
  const pr = all.pages.find((p) => p.page === 'possystem.lk/restaurant-pos');
  assert.deepEqual(pr, { page: 'possystem.lk/restaurant-pos', title: 'Restaurant POS | POS System', count: 1 });
  assert.deepEqual(names(await aud({ pages: ['possystem.lk/restaurant-pos'] })), ['Ruwan']);
  assert.deepEqual(names(await aud({ pages: ['possystem.lk/restaurant-pos', 'possystem.lk/retail-pos'] })), ['Nimal', 'Ruwan']);
  assert.deepEqual(names(await aud({ words: ['restaurant'] })), ['Kamal', 'Ruwan'], 'a word in a message (any case) or in a page they opened');
  assert.deepEqual(names(await aud({ words: ['pharmacy'] })), ['Nimal']);
  assert.deepEqual(names(await aud({ words: ['%'] })), ['Kamal', 'Nimal', 'Ruwan'], 'no usable word = no word filter');

  const other = await newTenant('Other');
  assert.equal((await other.api('post', '/wa-campaigns/audience').send({ words: ['restaurant'] })).body.count, 0, 'other workspaces see nothing');
});
