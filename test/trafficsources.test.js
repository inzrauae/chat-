import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { teardown, setup, newTenant, addWebsite } from './helpers.js';
import { classifySource, isBot } from '../src/lib/traffic.js';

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
  assert.equal(src(`${S}?gad_campaignid=123`, ''), 'google_ads');
  // AI assistants are their own source, recognised by website, app or the utm_source ChatGPT adds.
  const ai = (url, referrer) => { const r = classifySource({ url, referrer }); return `${r.source}:${r.detail}`; };
  assert.equal(ai(S, 'https://chatgpt.com/'), 'ai:ChatGPT');
  assert.equal(ai(`${S}?utm_source=chatgpt.com`, ''), 'ai:ChatGPT');
  assert.equal(ai(S, 'https://gemini.google.com/'), 'ai:Gemini');
  assert.equal(ai(S, 'https://www.perplexity.ai/'), 'ai:Perplexity');
  assert.equal(ai(S, 'https://claude.ai/'), 'ai:Claude');
  assert.equal(ai(S, 'https://copilot.microsoft.com/'), 'ai:Copilot');
  assert.equal(ai(S, 'android-app://com.openai.chatgpt/'), 'ai:ChatGPT');
  assert.equal(src(`${S}?utm_source=chatgpt.com&utm_medium=cpc`, ''), 'other_ads', 'a paid ad stays an ad');
  assert.equal(src(S, 'https://www.google.com/'), 'organic'); assert.equal(src(S, 'https://notchatgpt.com/'), 'referral'); assert.equal(src(S, 'https://thankyou.com/'), 'referral');
  // A link opened inside the Facebook app has no referrer, but the app names itself.
  assert.equal(classifySource({ url: S, referrer: '', userAgent: 'Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/450.0]' }).source, 'social');
  for (const ua of ['AdsBot-Google (+http://www.google.com/adsbot.html)', 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/120 Safari/537.36',
    'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)', 'Mozilla/5.0 (compatible; Baiduspider-render/2.0)', 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ShapBot/0.1.0']) assert.equal(isBot(ua), true, ua);
  for (const ua of ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36', 'Mozilla/5.0 (Linux; Android 13; CUBOT X30) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1']) assert.equal(isBot(ua), false, ua);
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
  // Google's crawler is not counted as a visit.
  await c.request.post(`/widget/v1/${site.widget_key}/session`).set('user-agent', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)').send({ url: 'https://possystem.lk/', referrer: '' });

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

test('AI assistants: visits recorded earlier as organic move to the AI source, with the chat that started from them', async () => {
  const t = await newTenant('AI');
  const site = (await addWebsite(t, 'ai.lk')).body.website;
  const { db } = await import('../src/db/index.js');
  const { up } = await import('../src/db/migrations/020_ai_sources.js');
  const base = { org_id: t.org.id, website_id: site.id };
  const open = async (id, visits, chatAt) => {
    const last = visits.at(-1);
    await db('visitors').insert({ ...base, id, token_hash: id, source: last[0], source_detail: last[1], created_at: '2026-12-01T00:00:00.000Z', last_seen_at: last[2] });
    for (const [source, source_detail, created_at] of visits) await db('visits').insert({ ...base, id: `${id}-${created_at}`.slice(0, 36), visitor_id: id, source, source_detail, created_at });
    const model = await db('conversations').first();
    await db('conversations').insert({ ...model, ...base, id: `c-${id}`, visitor_id: id, contact_id: null, assigned_user_id: null, department_id: null, source: 'organic', created_at: chatAt });
  };
  await open('a', [['organic', 'chatgpt.com', '2026-12-02']], '2026-12-03');
  await open('b', [['organic', 'google.com', '2026-12-02'], ['organic', 'gemini.google.com', '2026-12-05']], '2026-12-03'); // chatted after the Google visit
  await up(db);
  assert.deepEqual(await db('visits').where(base).orderBy('visitor_id').orderBy('created_at').select('source', 'source_detail'),
    [{ source: 'ai', source_detail: 'ChatGPT' }, { source: 'organic', source_detail: 'google.com' }, { source: 'ai', source_detail: 'Gemini' }]);
  assert.equal((await db('visitors').where({ id: 'b' }).first()).source, 'ai');
  assert.equal((await db('conversations').where({ id: 'c-a' }).first()).source, 'ai');
  assert.equal((await db('conversations').where({ id: 'c-b' }).first()).source, 'organic');
});

test('visitors history: visits of a period with the exact referring page, landing page and the chat they started', async () => {
  const t = await newTenant('History');
  const site = (await addWebsite(t, 'history.lk')).body.website;
  const session = (body) => c.request.post(`/widget/v1/${site.widget_key}/session`).send(body);
  const g = await session({ url: 'https://history.lk/pricing?utm_campaign=dec', referrer: 'https://www.google.lk/' });
  await session({ url: 'https://history.lk/', referrer: 'https://chatgpt.com/' });
  await session({ url: 'https://history.lk/', referrer: '' });
  assert.equal((await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', g.body.visitor_token).send({ body: 'Hi' })).status, 201);

  const from = new Date(Date.now() - 3600000).toISOString();
  const r = await t.api('get', `/visitors/history?from=${encodeURIComponent(from)}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 3); assert.equal(r.body.visitors, 3);
  assert.deepEqual(r.body.sources, { organic: 1, ai: 1, direct: 1 });
  const google = r.body.visits.find((v) => v.source === 'organic');
  assert.equal(google.referrer, 'https://www.google.lk/'); assert.equal(google.landing_url, 'https://history.lk/pricing?utm_campaign=dec');
  assert.ok(google.conversation_id, 'the chat is linked to the visit it started in');
  assert.equal(r.body.visits.find((v) => v.source === 'ai').source_detail, 'ChatGPT');
  // Another period, another website: nothing.
  assert.equal((await t.api('get', `/visitors/history?from=${encodeURIComponent(new Date(Date.now() + 3600000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 7200000).toISOString())}`)).body.total, 0);
  assert.equal((await t.api('get', `/visitors/history?from=${encodeURIComponent(from)}&website_id=none`)).body.total, 0);
});

test('which AI sent the visitors; test copies on localhost are not visitors; WhatsApp links and social apps are social media', async () => {
  const { isLocalUrl } = await import('../src/lib/traffic.js');
  for (const u of ['http://localhost:8000/shop/', 'http://127.0.0.1/', 'http://192.168.1.20/', 'http://10.0.0.5:3000/', 'http://mysite.test/', 'file:///C:/site/index.html']) assert.equal(isLocalUrl(u), true, u);
  for (const u of ['https://possystem.lk/', 'https://172.217.0.1/', '', null]) assert.equal(isLocalUrl(u), false, String(u));
  const src = (referrer) => { const r = classifySource({ url: 'https://possystem.lk/', referrer }); return `${r.source}:${r.detail}`; };
  assert.equal(src('https://l.wl.co/'), 'social:whatsapp');
  assert.equal(src('android-app://com.pinterest/'), 'social:pinterest');

  const t = await newTenant('WhichAI');
  const site = (await addWebsite(t, 'whichai.lk')).body.website;
  const session = (body) => c.request.post(`/widget/v1/${site.widget_key}/session`).send(body);
  await session({ url: 'https://whichai.lk/?utm_source=chatgpt.com', referrer: 'https://chatgpt.com/' });
  await session({ url: 'https://whichai.lk/?utm_source=chatgpt.com', referrer: '' });
  await session({ url: 'https://whichai.lk/', referrer: 'https://gemini.google.com/' });
  await session({ url: 'http://localhost:8000/', referrer: '' }); // the developer's test copy
  const r = await t.api('get', `/visitors/history?from=${encodeURIComponent(new Date(Date.now() - 3600000).toISOString())}`);
  assert.deepEqual(r.body.ai, { ChatGPT: 2, Gemini: 1 });
  assert.equal(r.body.total, 3, 'the localhost visit is not counted');
  const o = await t.api('get', '/overview');
  assert.deepEqual(o.body.sources.ai, { visits: 3, chats: 0, names: { ChatGPT: 2, Gemini: 1 } });
});

test('traffic clean-up: localhost visitors leave the visits, WhatsApp link wrapper becomes social', async () => {
  const t = await newTenant('Cleanup');
  const site = (await addWebsite(t, 'cleanup.lk')).body.website;
  const { db } = await import('../src/db/index.js');
  const { up } = await import('../src/db/migrations/022_traffic_fixes.js');
  const base = { org_id: t.org.id, website_id: site.id };
  await db('visitors').insert([{ ...base, id: 'loc1', token_hash: 'loc1', source: 'direct', landing_url: 'http://localhost:8000/', current_url: 'http://localhost:8000/x', created_at: '2026-12-01T00:00:00.000Z' },
    { ...base, id: 'wa1', token_hash: 'wa1', source: 'referral', source_detail: 'l.wl.co', landing_url: 'https://cleanup.lk/', created_at: '2026-12-01T00:00:00.000Z' }]);
  await db('visits').insert([{ ...base, id: 'vloc1', visitor_id: 'loc1', source: 'direct', landing_url: 'http://localhost:8000/', created_at: '2026-12-01T00:00:00.000Z' },
    { ...base, id: 'vwa1', visitor_id: 'wa1', source: 'referral', source_detail: 'l.wl.co', landing_url: 'https://cleanup.lk/', created_at: '2026-12-01T00:00:00.000Z' }]);
  await up(db);
  assert.equal((await db('visitors').where({ id: 'loc1' }).first()).source, 'bot');
  assert.equal(await db('visits').where({ id: 'vloc1' }).first(), undefined);
  assert.deepEqual(await db('visits').where({ id: 'vwa1' }).first('source', 'source_detail'), { source: 'social', source_detail: 'whatsapp' });
});

test('ad keyword (utm_term): kept on the visit, the visitor and the lead; Sales pipeline shows which keywords bring sales', async () => {
  assert.equal(classifySource({ url: 'https://possystem.lk/?gclid=x&utm_term=pos+system+sri+lanka&utm_matchtype=p', referrer: '' }).term, 'pos system sri lanka');
  assert.equal(classifySource({ url: 'https://possystem.lk/', referrer: 'https://www.google.com/' }).term, null);
  const t = await newTenant('Keywords');
  const { db } = await import('../src/db/index.js');
  const site = (await addWebsite(t, 'possystem.lk', 'https://possystem.lk')).body.website;
  const session = (body, tok) => { const r = c.request.post(`/widget/v1/${site.widget_key}/session`); return (tok ? r.set('x-visitor-token', tok) : r).send(body); };
  const a = await session({ url: 'https://possystem.lk/pricing?gclid=G1&utm_term=billing%20software', referrer: '', email: 'kw1@example.com', name: 'Kasun' });
  await session({ url: 'https://possystem.lk/features', referrer: 'https://possystem.lk/pricing' }, a.body.visitor_token); // a click inside the site keeps it
  await session({ url: 'https://possystem.lk/?gclid=G2&utm_term=Billing%20Software', referrer: '', email: 'kw2@example.com', name: 'Ruwan' });
  await session({ url: 'https://possystem.lk/?gclid=G3&utm_term=pos%20machine', referrer: '', email: 'kw3@example.com', name: 'Sahan' });
  const lead = await db('contacts').where({ org_id: t.org.id, email: 'kw1@example.com' }).first();
  assert.equal(lead.utm_term, 'billing software');
  assert.equal((await db('visitors').where({ contact_id: lead.id }).first()).utm_term, 'billing software');
  await db('contacts').where({ org_id: t.org.id, email: 'kw2@example.com' }).update({ stage: 'won', won_at: new Date().toISOString(), deal_value: 90000 });
  const p = (await t.api('get', '/pipeline?days=30')).body;
  assert.deepEqual(p.keywords.map((k) => [k.keyword.toLowerCase(), k.leads, k.won, k.won_value]), [['billing software', 2, 1, 90000], ['pos machine', 1, 0, 0]]);
  assert.ok(Object.values(p.stages).flatMap((s) => s.contacts).some((c2) => c2.utm_term === 'pos machine'));
  const h = (await t.api('get', `/visitors/history?from=${encodeURIComponent(new Date(Date.now() - 3600000).toISOString())}`)).body;
  assert.deepEqual(h.visits.map((x) => x.utm_term).filter(Boolean).sort(), ['Billing Software', 'billing software', 'pos machine']);
});

test('which other website sent the visitors: the referring domain, counted per website', async () => {
  const t = await newTenant('WhichSite');
  const site = (await addWebsite(t, 'whichsite.lk')).body.website;
  const session = (body) => c.request.post(`/widget/v1/${site.widget_key}/session`).send(body);
  await session({ url: 'https://whichsite.lk/', referrer: 'https://www.techblog.lk/best-pos-systems/' });
  await session({ url: 'https://whichsite.lk/pricing', referrer: 'https://techblog.lk/' });
  await session({ url: 'https://whichsite.lk/', referrer: 'https://partner.com/links' });
  await session({ url: 'https://whichsite.lk/', referrer: 'https://www.google.com/' });
  const r = await t.api('get', `/visitors/history?from=${encodeURIComponent(new Date(Date.now() - 3600000).toISOString())}`);
  assert.equal(r.body.sources.referral, 3);
  assert.deepEqual(r.body.referral, { 'techblog.lk': 2, 'partner.com': 1 });
});
