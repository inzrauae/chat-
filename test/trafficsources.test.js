import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { teardown, setup, newTenant, addWebsite } from './helpers.js';
import { classifySource } from '../src/lib/traffic.js';

let c;
before(async () => { c = await setup(); });
after(async () => { await teardown(); });

test('traffic source classifier: ads, organic, social, email, referral, direct', () => {
  const S = 'https://possystem.lk/';
  const src = (url, referrer) => classifySource({ url, referrer }).source;
  assert.equal(src(S, 'https://www.google.lk/'), 'organic');
  assert.equal(src(`${S}?gclid=x`, 'https://www.google.com/'), 'google_ads');
  assert.equal(src(`${S}?utm_source=facebook&utm_medium=paid`, 'https://m.facebook.com/'), 'meta_ads');
  assert.equal(src(`${S}?utm_source=ig&utm_medium=cpc`, ''), 'meta_ads');
  assert.equal(src(`${S}?fbclid=x`, 'https://l.facebook.com/'), 'social');
  assert.equal(src(S, 'https://l.instagram.com/'), 'social');
  assert.equal(src(`${S}?utm_source=newsletter&utm_medium=email`, ''), 'email');
  assert.equal(src(`${S}?msclkid=1`, 'https://www.bing.com/'), 'other_ads');
  assert.equal(src(S, 'https://lankabusiness.lk/'), 'referral');
  assert.equal(src(S, ''), 'direct');
  assert.equal(classifySource({ url: `${S}pricing`, referrer: 'https://www.possystem.lk/' }).internal, true);
  assert.equal(classifySource({ url: `${S}?utm_source=facebook&utm_medium=paid&utm_campaign=dec-sale`, referrer: '' }).campaign, 'dec-sale');
});

test('visits are recorded with their source; visitors list and overview show them', async () => {
  const t = await newTenant('Traffic');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  const session = (body) => c.request.post(`/widget/v1/${site.widget_key}/session`).send(body);

  const g = await session({ url: 'https://possystem.lk/?gclid=abc', referrer: 'https://www.google.com/' });
  const tok = g.body.visitor_token;
  // Clicking to another page of the same site is not a new visit and keeps the source.
  await session({ token: tok, url: 'https://possystem.lk/pricing', referrer: 'https://possystem.lk/?gclid=abc' });
  await session({ url: 'https://possystem.lk/', referrer: 'https://www.google.lk/' });
  await session({ url: 'https://possystem.lk/?utm_source=facebook&utm_medium=paid&utm_campaign=dec', referrer: 'https://m.facebook.com/' });
  await session({ url: 'https://possystem.lk/', referrer: '' });

  // The Google Ads visitor starts a chat: the chat is counted for Google Ads.
  assert.equal((await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', tok).send({ body: 'Hi' })).status, 201);

  const { db } = await import('../src/db/index.js');
  const v = await db('visitors').where({ website_id: site.id }).orderBy('created_at').first();
  assert.equal(v.source, 'google_ads');
  assert.equal(v.landing_url, 'https://possystem.lk/?gclid=abc');

  const o = await t.api('get', '/overview');
  assert.equal(o.status, 200);
  assert.deepEqual(o.body.sources, { google_ads: { visits: 1, chats: 1 }, organic: { visits: 1, chats: 0 }, meta_ads: { visits: 1, chats: 0 }, direct: { visits: 1, chats: 0 } });
});
