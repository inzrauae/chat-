import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { teardown, setup, newTenant, addWebsite } from './helpers.js';

let c;
before(async () => { c = await setup(); });
after(teardown);

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();

test('won sales go back to the ads: Google Ads conversions file (gclid) and Meta Purchase events (Conversions API)', async () => {
  const t = await newTenant('Ads');
  const { db } = await import('../src/db/index.js');
  const adconv = await import('../src/services/adconversions.js');
  const site = (await addWebsite(t, 'possystem.lk', 'https://possystem.lk')).body.website;
  const base = { org_id: t.org.id, tags: '[]', attributes: '{}' };
  await db('contacts').insert([
    { ...base, id: 'ad1', name: 'Nimal Perera', phone: '0771234567', email: 'Nimal@Example.com', stage: 'won', won_at: ago(2), deal_value: 95000, created_at: ago(30) },
    { ...base, id: 'ad2', name: 'Kamal', phone: null, email: null, stage: 'won', won_at: ago(3), deal_value: 50000, created_at: ago(30) },
    { ...base, id: 'ad3', name: 'Old sale', phone: '0711111111', stage: 'won', won_at: ago(24 * 10), deal_value: 1, created_at: ago(24 * 20) },
    { ...base, id: 'ad4', name: 'Still talking', phone: '0712222222', stage: 'interested', created_at: ago(30) },
  ]);
  const visitor = (id, contact) => ({ id, org_id: t.org.id, website_id: site.id, contact_id: contact, token_hash: `ads-${id}`, created_at: ago(48) });
  await db('visitors').insert([visitor('av1', 'ad1'), visitor('av2', 'ad2'), visitor('av3', 'ad3'), visitor('av4', 'ad4')]);
  const visit = (id, v, url, h) => ({ id, org_id: t.org.id, website_id: site.id, visitor_id: v, source: 'google_ads', landing_url: url, created_at: ago(h) });
  await db('visits').insert([
    visit('vv1', 'av1', 'https://possystem.lk/?gclid=GCLID-NIMAL&gad_source=1', 24),
    visit('vv2', 'av1', 'https://possystem.lk/pricing?fbclid=FBCLID-NIMAL', 10),
    visit('vv3', 'av2', 'https://possystem.lk/?gclid=GCLID-KAMAL', 5),
    visit('vv4', 'av2', 'https://possystem.lk/?gclid=GCLID-AFTER-SALE', 1), // clicked after the sale: not the ad that brought it
    visit('vv5', 'av4', 'https://possystem.lk/?gclid=GCLID-NOT-WON', 5),
  ]);

  // Google Ads: off until turned on; then a secret link with one row per won sale that came from a Google click.
  assert.equal((await t.api('get', '/ad-conversions')).body.google.ready, false);
  const g = (await t.api('put', '/ad-conversions/google').send({ conversion_name: 'Won sale' })).body;
  assert.ok(g.ready && g.feed_url.includes('/api/public/google-ads/'));
  assert.equal(g.in_file, 2);
  const path = new URL(g.feed_url).pathname;
  const file = await c.request.get(path);
  assert.equal(file.status, 200);
  const lines = file.text.trim().split('\n');
  assert.equal(lines[0], 'Parameters:TimeZone=+0530');
  assert.equal(lines[1], 'Google Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency');
  assert.deepEqual(lines.slice(2).map((l) => l.split(',')[0]).sort(), ['GCLID-KAMAL', 'GCLID-NIMAL']);
  assert.match(lines.find((l) => l.startsWith('GCLID-NIMAL')), /^GCLID-NIMAL,Won sale,\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,95000,LKR$/);
  assert.equal((await c.request.get(`${path}?website_id=someone-else`)).text.trim().split('\n').length, 2, 'another website: header only');
  assert.equal((await c.request.get('/api/public/google-ads/wrong-token-wrong-token-wrong.csv')).status, 404);
  const renewed = (await t.api('put', '/ad-conversions/google').send({ new_link: true })).body;
  assert.notEqual(renewed.feed_url, g.feed_url);
  assert.equal((await c.request.get(path)).status, 404, 'the old link stops working');

  // Meta: a wrong token is refused; a good one saves the Pixel. Each won sale of the last 7 days goes out once.
  assert.equal((await t.api('post', '/ad-conversions/pixels').send({ website_id: site.id, pixel_id: '878368788428143', access_token: 'bad-token' })).status, 400);
  const px = await t.api('post', '/ad-conversions/pixels').send({ website_id: site.id, pixel_id: '878368788428143', access_token: 'good-token' });
  assert.equal(px.status, 201);
  assert.equal((await t.api('post', '/ad-conversions/pixels').send({ website_id: site.id, pixel_id: '111111111111', access_token: 'good-token' })).status, 400, 'one Pixel per website');
  adconv.testOutbox.length = 0;
  assert.equal(await adconv.sendPending(), 1);
  const sent = adconv.testOutbox.filter((r) => r.method === 'POST');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, '/878368788428143/events');
  const ev = sent[0].body.data[0];
  assert.equal(ev.event_name, 'Purchase'); assert.equal(ev.event_id, 'won_ad1'); assert.equal(ev.action_source, 'system_generated');
  assert.deepEqual(ev.custom_data, { currency: 'LKR', value: 95000, content_name: 'Won sale' });
  assert.deepEqual(ev.user_data.em, [sha('nimal@example.com')]);
  assert.deepEqual(ev.user_data.ph, [sha('94771234567')]);
  assert.deepEqual(ev.user_data.fn, [sha('nimal')]); assert.deepEqual(ev.user_data.ln, [sha('perera')]);
  assert.match(ev.user_data.fbc, /^fb\.1\.\d+\.FBCLID-NIMAL$/);
  assert.ok(!sent[0].body.test_event_code);
  assert.equal(await adconv.sendPending(), 0, 'not sent twice');
  const rows = Object.fromEntries((await db('contacts').whereIn('id', ['ad1', 'ad2', 'ad3']).select('id', 'meta_sent_at', 'meta_error')).map((r) => [r.id, r]));
  assert.ok(rows.ad1.meta_sent_at);
  assert.match(rows.ad2.meta_error, /No email, phone/);
  assert.ok(!rows.ad3.meta_sent_at && !rows.ad3.meta_error, 'older than 7 days: Meta would refuse it');

  const ov = (await t.api('get', '/ad-conversions')).body;
  assert.equal(ov.pixels[0].sent, 1);
  assert.deepEqual(Object.fromEntries(ov.recent.map((r) => [r.id, [r.google, r.meta]])), { ad1: ['in_file', 'sent'], ad2: ['in_file', 'error'], ad3: ['no_click', 'too_old'] });
  assert.ok(!JSON.stringify(ov).includes('good-token'), 'the token is never returned');

  // Test event: needs Meta's test code and is marked as a test.
  assert.equal((await t.api('post', `/ad-conversions/pixels/${px.body.id}/test`).send({ test_code: 'hello' })).status, 400);
  assert.equal((await t.api('post', `/ad-conversions/pixels/${px.body.id}/test`).send({ test_code: 'TEST4321' })).status, 200);
  assert.equal(adconv.testOutbox.at(-1).body.test_event_code, 'TEST4321');

  assert.equal((await t.api('delete', `/ad-conversions/pixels/${px.body.id}`)).status, 200);
});

test('a website visitor who shares their phone or email → Lead event to the Pixel (Conversions API), with the same event id as the browser Pixel', async () => {
  const t = await newTenant('Leads');
  const adconv = await import('../src/services/adconversions.js');
  const site = (await addWebsite(t, 'possystem.lk', 'https://possystem.lk')).body.website;
  const W = `/widget/v1/${site.widget_key}`;
  const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1';
  const s = await c.request.post(`${W}/session`).set('user-agent', UA).send({ url: 'https://possystem.lk/pricing?fbclid=FBCLID-LEAD', referrer: '', fbp: 'fb.1.1700000000000.123456789', fbc: 'not a cookie' });
  const vid = s.body.visitor.id;
  // No Pixel yet: nothing is sent.
  adconv.testOutbox.length = 0;
  await c.request.post(`${W}/identify`).set('x-visitor-token', s.body.visitor_token).send({ name: 'Amal Silva', phone: '+94 77 999 8888' });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(adconv.testOutbox.filter((r) => r.method === 'POST').length, 0);

  assert.equal((await t.api('post', '/ad-conversions/pixels').send({ pixel_id: '878368788428143', access_token: 'good-token' })).status, 201);
  const s2 = await c.request.post(`${W}/session`).set('user-agent', UA).send({ url: 'https://possystem.lk/?fbclid=FBCLID-2', referrer: '', fbp: 'fb.1.1700000000000.222' });
  adconv.testOutbox.length = 0;
  await c.request.post(`${W}/identify`).set('x-visitor-token', s2.body.visitor_token).send({ email: 'Lead@Example.com' });
  await new Promise((r) => setTimeout(r, 100));
  const sent = adconv.testOutbox.filter((r) => r.method === 'POST');
  assert.equal(sent.length, 1);
  const ev = sent[0].body.data[0];
  assert.equal(ev.event_name, 'Lead'); assert.equal(ev.action_source, 'website'); assert.equal(ev.event_id, `lead_${s2.body.visitor.id}`);
  assert.equal(ev.event_source_url, 'https://possystem.lk/?fbclid=FBCLID-2');
  assert.deepEqual(ev.user_data.em, [sha('lead@example.com')]);
  assert.equal(ev.user_data.fbp, 'fb.1.1700000000000.222');
  assert.match(ev.user_data.fbc, /^fb\.1\.\d+\.FBCLID-2$/);
  assert.equal(ev.user_data.client_user_agent, UA);
  // Telling us more later (a phone after the email) is not a second lead.
  await c.request.post(`${W}/identify`).set('x-visitor-token', s2.body.visitor_token).send({ phone: '+94 77 111 2222' });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(adconv.testOutbox.filter((r) => r.method === 'POST').length, 1);
  assert.ok(vid);
});
