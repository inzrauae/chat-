import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newTenant } from './helpers.js';

let lf; let ov; let map; let dbm;
before(async () => {
  await setup();
  lf = await import('../src/services/leadfinder.js'); ov = await import('../src/services/overture.js'); map = await import('../src/services/overture-map.js'); dbm = await import('../src/db/index.js');
});
after(teardown);

const place = (id, name, lon, lat, path, extra = {}) => ({ id, names: { primary: name }, bbox: { xmin: lon, xmax: lon, ymin: lat, ymax: lat }, taxonomy: { hierarchy: path.split('>') },
  addresses: [{ freeform: `${name} road`, locality: 'Town', country: 'LK' }], confidence: 0.9, websites: [], emails: [], phones: [], socials: [], ...extra });

test('overture map: district from the location, business type from the taxonomy, closed or uncontactable places dropped', () => {
  assert.equal(map.districtOf(79.8612, 6.9271), 'LK-11'); // Colombo Fort
  assert.equal(map.districtOf(80.6337, 7.2906), 'LK-21'); // Kandy
  assert.equal(map.districtOf(80.2170, 6.0329), 'LK-31'); // Galle
  assert.equal(map.districtOf(80.0255, 9.6615), 'LK-41'); // Jaffna
  assert.equal(map.districtOf(85, 20), null);
  assert.equal(map.lfCategoryOf('shopping>specialty_store>hardware_home_and_garden_store>hardware_store'), 'hardware');
  assert.equal(map.lfCategoryOf('shopping>specialty_store>pharmacy_and_drug_store>pharmacy'), 'pharmacies');
  assert.equal(map.lfCategoryOf('food_and_drink>casual_eatery>bakery'), 'bakeries');
  assert.equal(map.lfCategoryOf('food_and_drink>casual_eatery>cafe'), 'restaurants');
  assert.equal(map.lfCategoryOf('cultural_and_historic>place_of_worship'), null);
  const r = map.placeRow(place('a', 'Kandy Hardware', 80.6337, 7.2906, 'shopping>specialty_store>hardware_home_and_garden_store>hardware_store', { emails: ['Sales@KandyHW.lk', 'bad'], phones: ['+94812223344'] }), 'rel');
  assert.equal(r.district, 'LK-21'); assert.equal(r.lf_category, 'hardware'); assert.equal(r.emails, '["sales@kandyhw.lk"]'); assert.equal(r.phone, '+94812223344');
  assert.equal(map.placeRow(place('b', 'Closed', 80.6, 7.29, 'lodging>hotel', { phones: ['1'], operating_status: 'permanently_closed' }), 'rel'), null);
  assert.equal(map.placeRow(place('c', 'Nothing', 80.6, 7.29, 'lodging>hotel'), 'rel'), null, 'no way to contact it');
  assert.deepEqual(lf.guessHosts('Kandy Hardware (Pvt) Ltd'), ['kandyhardware.lk', 'kandyhardware.com']);
  assert.deepEqual(lf.guessHosts('ABC'), []);
});

test('lead finder: all free sources (Overture Maps + OpenStreetMap) in one search, same business kept once, own words, website guessed from the name', async () => {
  const t = await newTenant('Overture');
  const rows = [
    place('o1', 'Kandy Hardware', 80.6337, 7.2906, 'shopping>specialty_store>hardware_home_and_garden_store>hardware_store', { emails: ['sales@kandyhw.lk'], phones: ['+94812223344'] }),
    place('o2', 'Hill Paints', 80.64, 7.30, 'shopping>specialty_store>hardware_home_and_garden_store>hardware_store', { socials: ['https://www.facebook.com/hillpaints'], phones: ['0771234567'] }),
    place('o3', 'Colombo Tools', 79.8612, 6.9271, 'shopping>specialty_store>hardware_home_and_garden_store>hardware_store', { emails: ['x@ct.lk'] }),
    place('o4', 'Lanka Garments', 80.64, 7.29, 'services_and_business>b2b_service>manufacturer>textile_manufacturer', { emails: ['info@lankagarments.lk'] }),
  ].map((r) => map.placeRow(r, '2026-12-16.0'));
  ov.testHooks.rows = rows;
  ov.http.fetch = async () => ({ ok: true, status: 200, text: async () => '<Prefix>release/2026-11-18.0/</Prefix><Prefix>release/2026-12-16.0/</Prefix>' });
  assert.equal(await ov.syncOverture(), 'synced');
  assert.equal(await ov.syncOverture(), 'current', 'the same release is not copied twice');
  assert.equal((await ov.syncState()).count, 4);

  lf.http.fetch = async () => ({ ok: true, status: 200, json: async () => ({ elements: [
    { type: 'node', id: 1, tags: { name: 'Kandy Hardware', shop: 'hardware', phone: '081 222 3344' } }, // also in Overture: kept once
    { type: 'node', id: 2, tags: { name: 'Peradeniya Hardware', shop: 'hardware', email: 'p@phw.lk' } },
  ] }) });
  const rb = await import('../src/services/rainbowpages.js'); rb.resetCache();
  const rbUrls = [];
  rb.http.fetch = async (url) => {
    rbUrls.push(url); const u = new URL(url);
    if (u.pathname.endsWith('/Public/Categories')) return { ok: true, status: 200, json: async () => ({ success: true, data: [{ slug: 'constructions', categories: [{ slug: 'hardware---retail', name: 'Hardware - Retail' }, { slug: 'hardware-tools-equipment', name: 'Hardware Tools Equipment' }, { slug: 'pharmacies', name: 'Pharmacies' }] }] }) };
    return { ok: true, status: 200, json: async () => ({ success: true, data: { totalPages: 1, items: [
      { id: 'rb1', slug: 'kandy-hardware', title: 'Kandy Hardware', address: 'No 5 Peradeniya Road Kandy', telephone: '0812223344', categorySlug: 'hardware---retail' }, // in Overture too: kept once
      { id: 'rb2', slug: 'digana-tools', title: 'Digana Tools (Pvt) Ltd', address: 'Main Street Digana', telephone: '0812345678,0771234567', email: 'Sales@DiganaTools.lk', categorySlug: 'hardware---retail' },
      { id: 'rb3', slug: 'colombo-hw', title: 'Colombo Hardware', address: 'Main Street Colombo 11', telephone: '0112345678', email: 'x@colombohw.lk', categorySlug: 'hardware---retail' }, // another district
    ] } }) };
  };
  const looked = [];
  lf.http.lookup = async (host) => { looked.push(host); if (host === 'hillpaints.lk') return { address: '203.0.113.9' }; throw new Error('ENOTFOUND'); };
  lf.http.get = async (url) => {
    if (url === 'http://hillpaints.lk/') return { status: 200, url, text: '<title>Hill Paints - Kandy</title><a href="mailto:shop@hillpaints.lk">mail</a>' };
    if (url.endsWith('/robots.txt')) return { status: 404, url, text: '' };
    throw new Error('not found');
  };

  const s = await t.api('post', '/lead-finder/searches').send({ category: 'hardware', area: 'LK-21', source: 'all' });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  await lf.runLeadFinderTick({ force: true }); // Overture
  await lf.runLeadFinderTick({ force: true }); // Rainbow Pages
  await lf.runLeadFinderTick({ force: true }); // OpenStreetMap
  assert.deepEqual(rbUrls.map((u) => new URL(u).searchParams.get('categorySlug')).filter(Boolean), ['hardware---retail'], 'suppliers to the trade are not read');
  let leads = (await t.api('get', '/lead-finder/leads')).body.items;
  assert.deepEqual(leads.map((l) => `${l.name}/${l.source}`).sort(), ['Digana Tools (Pvt) Ltd/rainbow', 'Hill Paints/overture', 'Kandy Hardware/overture', 'Peradeniya Hardware/osm'], 'Colombo is another district; Kandy Hardware once');
  const dt = leads.find((l) => l.source === 'rainbow');
  assert.equal(dt.phone, '0771234567, 0812345678', 'mobile first'); assert.equal(dt.city, 'Digana');
  assert.deepEqual(dt.emails, [{ email: 'sales@diganatools.lk', found_on: 'https://rainbowpages.lk/business/digana-tools' }]);
  const hp = leads.find((l) => l.name === 'Hill Paints');
  assert.deepEqual(hp.socials, ['https://www.facebook.com/hillpaints']); assert.equal(hp.website, null);
  assert.match(leads.find((l) => l.name === 'Kandy Hardware').emails[0].found_on, /^https:\/\/explore\.overturemaps\.org\//);

  await lf.runLeadFinderTick({ force: true }); // reads websites: Hill Paints' name is tried as a website
  leads = (await t.api('get', '/lead-finder/leads')).body.items;
  const hp2 = leads.find((l) => l.name === 'Hill Paints');
  assert.equal(hp2.website, 'http://hillpaints.lk/'); assert.deepEqual(hp2.emails.map((e) => e.email), ['shop@hillpaints.lk']);
  await lf.runLeadFinderTick({ force: true });
  const o = (await t.api('get', '/lead-finder')).body;
  assert.equal(o.searches[0].status, 'done'); assert.equal(o.overture.count, 4); assert.equal(o.sources.all, 'All free sources');

  // Your own words: OpenStreetMap cannot, Overture can.
  assert.equal((await t.api('post', '/lead-finder/searches').send({ category: 'custom', area: 'LK-21', source: 'osm', keyword: 'garment' })).status, 400);
  const w = await t.api('post', '/lead-finder/searches').send({ category: 'custom', area: 'LK', source: 'all', keyword: 'garment factory' });
  assert.equal(w.status, 201, JSON.stringify(w.body));
  await lf.runLeadFinderTick({ force: true });
  leads = (await t.api('get', `/lead-finder/leads?search_id=${w.body.id}`)).body.items;
  assert.deepEqual(leads.map((l) => l.name), ['Lanka Garments']);

  // Into contacts: the source is named in the note.
  await t.api('post', '/lead-finder/leads/add').send({ ids: leads.map((l) => l.id) });
  const c = await dbm.db('contacts').where({ org_id: t.org.id, email: 'info@lankagarments.lk' }).first();
  assert.match(c.notes, /Overture Maps/);
});
