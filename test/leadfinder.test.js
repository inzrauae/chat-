import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newTenant } from './helpers.js';

let lf; let dbm;
before(async () => {
  await setup();
  lf = await import('../src/services/leadfinder.js'); dbm = await import('../src/db/index.js');
});
after(teardown);

test('lead finder helpers: emails from a page (mailto, text, [at], Cloudflare), contact links, robots.txt', () => {
  const cf = (email, key = 0x2a) => key.toString(16).padStart(2, '0') + [...email].map((ch) => (ch.charCodeAt(0) ^ key).toString(16).padStart(2, '0')).join('');
  const html = `<a href="mailto:Sales@Kandyhardware.lk?subject=Hi">Mail</a> info [at] kandyhardware.lk
    <span class="__cf_email__" data-cfemail="${cf('owner@gmail.com')}">[email&#160;protected]</span>
    <img src="logo@2x.png"> you@example.com <a href="/contact-us">Contact us</a> <a href="https://facebook.com/x">About on FB</a> <a href="/about">About</a>`;
  assert.deepEqual(lf.extractEmails(html).sort(), ['info@kandyhardware.lk', 'owner@gmail.com', 'sales@kandyhardware.lk']);
  assert.deepEqual(lf.contactLinks(html, 'https://www.kandyhardware.lk/'), ['https://www.kandyhardware.lk/contact-us', 'https://www.kandyhardware.lk/about']);
  const robots = 'User-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /private\nAllow: /private/contact\n';
  assert.equal(lf.robotsAllows(robots, '/'), true);
  assert.equal(lf.robotsAllows(robots, '/private/x'), false);
  assert.equal(lf.robotsAllows(robots, '/private/contact'), true);
  assert.equal(lf.robotsAllows('User-agent: *\nDisallow: /', '/contact'), false);
  assert.equal(lf.normWebsite('kandyhardware.lk'), 'http://kandyhardware.lk/');
});

test('lead finder: OpenStreetMap search, websites read in the background, add to contacts', async () => {
  const t = await newTenant('Leads');
  const calls = [];
  lf.http.fetch = async (url, opts) => {
    calls.push({ url, body: decodeURIComponent(String(opts.body)) });
    return { ok: true, status: 200, json: async () => ({ elements: [
      { type: 'node', id: 1, tags: { name: 'Kandy Hardware', shop: 'hardware', website: 'kandyhardware.lk', phone: '081 222 3344', 'addr:city': 'Kandy' } },
      { type: 'way', id: 2, tags: { name: 'Lanka Paints', shop: 'paint', email: 'hello@lankapaints.lk', phone: '+94 77 123 4567' } },
      { type: 'node', id: 3, tags: { name: 'Hill Tools', shop: 'hardware', website: 'https://www.facebook.com/hilltools' } },
      { type: 'node', id: 4, tags: { name: 'Secret Shop', shop: 'hardware', website: 'https://secret.lk' } },
      { type: 'node', id: 5, tags: { shop: 'hardware' } }, // no name: skipped
    ] }) };
  };
  const pages = {
    'http://kandyhardware.lk/robots.txt': { status: 404, text: '' },
    'http://kandyhardware.lk/': { status: 200, text: '<a href="/contact">Contact</a> Call us', url: 'http://kandyhardware.lk/' },
    'http://kandyhardware.lk/contact': { status: 200, text: 'Email: sales@kandyhardware.lk or owner.kh@gmail.com', url: 'http://kandyhardware.lk/contact' },
    'https://secret.lk/robots.txt': { status: 200, text: 'User-agent: *\nDisallow: /' },
  };
  const got = [];
  lf.http.get = async (url) => { got.push(url); if (!pages[url]) throw new Error('not found'); return { url, ...pages[url] }; };

  const bad = await t.api('post', '/lead-finder/searches').send({ category: 'hardware', area: 'LK-21', source: 'google' });
  assert.equal(bad.status, 400, 'Google needs the key first');
  const s = await t.api('post', '/lead-finder/searches').send({ category: 'hardware', area: 'LK-21', source: 'osm' });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  assert.equal((await t.api('post', '/lead-finder/searches').send({ category: 'hardware', area: 'LK-21', source: 'osm' })).status, 400, 'no duplicate search');

  assert.equal(await lf.runLeadFinderTick({ force: true }), 'fetched');
  assert.match(calls[0].body, /area\["ISO3166-2"="LK-21"\]/);
  assert.match(calls[0].body, /\["shop"~"\^\(hardware\|/);
  let leads = (await t.api('get', '/lead-finder/leads')).body.items;
  assert.equal(leads.length, 4);
  assert.deepEqual(leads.find((l) => l.name === 'Lanka Paints').emails.map((e) => e.email), ['hello@lankapaints.lk']);

  assert.equal(await lf.runLeadFinderTick({ force: true }), 'crawled');
  assert.ok(!got.some((u) => u.includes('facebook')), 'a Facebook page is not read');
  assert.ok(!got.includes('https://secret.lk/'), 'robots.txt is respected');
  leads = (await t.api('get', '/lead-finder/leads?has_email=1')).body.items;
  assert.deepEqual(leads.map((l) => l.name).sort(), ['Kandy Hardware', 'Lanka Paints']);
  const kh = leads.find((l) => l.name === 'Kandy Hardware');
  assert.deepEqual(kh.emails, [{ email: 'sales@kandyhardware.lk', found_on: 'http://kandyhardware.lk/contact' }, { email: 'owner.kh@gmail.com', found_on: 'http://kandyhardware.lk/contact' }]);
  assert.match((await t.api('get', '/lead-finder/leads')).body.items.find((l) => l.name === 'Secret Shop').crawl_error, /robots/);

  await lf.runLeadFinderTick({ force: true });
  const ov = (await t.api('get', '/lead-finder')).body;
  assert.equal(ov.searches[0].status, 'done'); assert.equal(ov.searches[0].found, 4); assert.equal(ov.searches[0].with_email, 2);

  // Add to contacts: the first email, the phone in +94 form, tags; one already in contacts is linked, not doubled.
  assert.equal((await t.api('post', '/contacts').send({ name: 'Paints', email: 'hello@lankapaints.lk' })).status, 201);
  const add = await t.api('post', '/lead-finder/leads/add').send({ ids: leads.map((l) => l.id) });
  assert.deepEqual(add.body, { added: 1, linked: 1 });
  const c = await dbm.db('contacts').where({ org_id: t.org.id, email: 'sales@kandyhardware.lk' }).first();
  assert.equal(c.phone, '+94812223344'); assert.equal(c.stage, 'new'); assert.equal(c.source, 'lead_finder');
  assert.deepEqual(JSON.parse(c.tags), ['lead finder', 'Hardware stores']);
  assert.equal((await t.api('get', '/lead-finder/leads?status=added')).body.items.length, 2);

  // Another workspace sees nothing; deleting the search keeps the businesses already added.
  const other = await newTenant('Other');
  assert.equal((await other.api('get', '/lead-finder/leads')).body.items.length, 0);
  assert.equal((await other.api('post', `/lead-finder/searches/${s.body.id}/pause`)).status, 404);
  await t.api('post', `/lead-finder/searches/${s.body.id}/delete`);
  assert.equal((await t.api('get', '/lead-finder/leads')).body.items.length, 2);
});

test('lead finder: Google Places with the workspace key (checked, never returned), pages of results', async () => {
  const t = await newTenant('Gp');
  const seen = [];
  lf.http.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body); seen.push({ key: opts.headers['X-Goog-Api-Key'], body });
    if (opts.headers['X-Goog-Api-Key'] !== 'AIza-good') return { ok: false, status: 400, json: async () => ({ error: { message: 'API key not valid.' } }) };
    if (!body.pageToken) return { ok: true, status: 200, json: async () => ({ places: [{ id: 'p1', displayName: { text: 'Galle Fort Hotel' }, formattedAddress: '28 Church St, Galle, Sri Lanka', websiteUri: 'https://gallefort.example/', nationalPhoneNumber: '091 223 2870', primaryTypeDisplayName: { text: 'Hotel' } }], nextPageToken: 'n2' }) };
    return { ok: true, status: 200, json: async () => ({ places: [{ id: 'p2', displayName: { text: 'Closed Inn' }, businessStatus: 'CLOSED_PERMANENTLY' }, { id: 'p3', displayName: { text: 'Same Site Hotel' }, websiteUri: 'http://www.gallefort.example' }] }) };
  };
  lf.http.get = async () => { throw new Error('offline'); };
  assert.equal((await t.api('put', '/lead-finder/google').send({ key: 'AIza-bad' })).status, 400);
  assert.deepEqual((await t.api('put', '/lead-finder/google').send({ key: 'AIza-good' })).body, { google: true });
  assert.ok(!JSON.stringify((await t.api('get', '/lead-finder')).body).includes('AIza'));
  assert.ok(!JSON.stringify((await t.api('get', '/integrations')).body).includes('key_enc'));
  const s = await t.api('post', '/lead-finder/searches').send({ category: 'hotels', area: 'LK-31', source: 'google' });
  assert.equal(s.status, 201);
  await lf.runLeadFinderTick({ force: true }); await lf.runLeadFinderTick({ force: true });
  assert.equal(seen.at(-2).body.textQuery, 'hotel in Galle District, Sri Lanka');
  assert.equal(seen.at(-1).body.pageToken, 'n2');
  const leads = (await t.api('get', '/lead-finder/leads')).body.items;
  assert.deepEqual(leads.map((l) => l.name), ['Galle Fort Hotel'], 'closed places and the same website again are skipped');
  assert.equal(leads[0].city, ' Galle'.trim());
  await lf.runLeadFinderTick({ force: true });
  assert.match((await t.api('get', '/lead-finder/leads')).body.items[0].crawl_error, /not reachable/);

  // Free monthly limit: key check (1) + 2 pages = 3 requests counted; at the limit Google waits, nothing more is sent.
  assert.deepEqual((await t.api('get', '/lead-finder')).body.google_usage, { used: 3, limit: 950 });
  process.env.PLACES_MONTHLY_LIMIT = '4';
  try {
    const s2 = await t.api('post', '/lead-finder/searches').send({ category: 'pharmacies', area: 'LK-31', source: 'google' });
    assert.equal(s2.status, 201);
    await lf.runLeadFinderTick({ force: true }); // 4th request: first page, more pages to come
    const sent = seen.length;
    assert.equal(await lf.runLeadFinderTick({ force: true }), 'done');
    assert.equal(seen.length, sent, 'no request past the free limit');
    const st = (await t.api('get', '/lead-finder')).body;
    assert.deepEqual(st.google_usage, { used: 4, limit: 4 });
    const held = st.searches.find((x) => x.id === s2.body.id);
    assert.equal(held.status, 'running'); assert.match(held.last_error, /free Google requests are used/);
    assert.equal((await t.api('post', '/lead-finder/searches').send({ category: 'hotels', area: 'LK-11', source: 'google' })).status, 400);
    assert.equal((await t.api('post', '/lead-finder/searches').send({ category: 'hotels', area: 'LK-11', source: 'osm' })).status, 201, 'OpenStreetMap still works');
  } finally { delete process.env.PLACES_MONTHLY_LIMIT; }
});
