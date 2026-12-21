import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newTenant } from './helpers.js';

let lf; let rb;
before(async () => {
  await setup();
  lf = await import('../src/services/leadfinder.js'); rb = await import('../src/services/rainbowpages.js');
});
after(teardown);

const CATS = [
  { slug: 'hospitality', categories: [{ slug: 'hotels', name: 'Hotels' }, { slug: 'hotel---galle', name: 'Hotel - Galle' }, { slug: 'hotel---kandy', name: 'Hotel - Kandy' }, { slug: 'hotel-equipment', name: 'Hotel Equipment' }] },
  { slug: 'industrial', categories: [{ slug: 'garments-manufacturers', name: 'Garments Ready made - Manufacturers & Wholesalers' }, { slug: 'hotels', name: 'Hotels' }] },
];

test('Rainbow Pages: where a listing is (map point, town in the address, area code), what is read for a search', async () => {
  assert.equal(rb.placeOfListing({ mapsLat: 7.2906, mapsLng: 80.6337, address: 'Somewhere' }).district, 'LK-21', 'map point in Kandy');
  assert.deepEqual(rb.placeOfListing({ address: 'No 12 Negombo Rd   Kandana' }), { district: 'LK-12', town: 'Kandana' }, 'the last town named wins');
  assert.deepEqual(rb.placeOfListing({ address: 'No:138 Sri Sumanatissa Road Colombo 12' }), { district: 'LK-11', town: 'Colombo' });
  assert.deepEqual(rb.placeOfListing({ address: 'Main Street', telephone: '0771234567,0912234567' }), { district: 'LK-31', town: null }, 'landline area code');
  assert.deepEqual(rb.placeOfListing({ address: 'Main Street', telephone: '0771234567' }), { district: null, town: null });

  rb.resetCache();
  const asked = [];
  rb.http.fetch = async (url) => { asked.push(url); return { ok: true, status: 200, json: async () => ({ success: true, data: CATS }) }; };
  assert.deepEqual((await rb.plan({ category: 'hotels', area: 'LK' })).map((p) => p.slug), ['hotels', 'hotel---galle', 'hotel---kandy'], 'not hotel equipment; each category once');
  assert.deepEqual((await rb.plan({ category: 'hotels', area: 'LK-31' })).map((p) => p.slug), ['hotels', 'hotel---galle'], 'a town category of another district is not read');
  assert.deepEqual(await rb.plan({ category: 'custom', area: 'LK', keyword: 'Garments' }), [{ slug: 'garments-manufacturers' }, { q: 'Garments' }]);
  assert.equal(asked.length, 1, 'categories are fetched once a day');

  const b = rb.fromRainbow({ id: 'x1', slug: 'sea-view', title: '  Sea  View Hotel ', address: 'Beach Rd Unawatuna', telephone: '0912234567, 0771234567', whatsAppNumber: '+94 77 123 4567', email: 'Info@SeaView.lk, bad-email', website: 'http://www.seaview.lk', categorySlug: 'hotels' }, { hotels: 'Hotels' });
  assert.deepEqual(b, { source: 'rainbow', source_ref: 'x1', name: 'Sea View Hotel', kind: 'Hotels', address: 'Beach Rd Unawatuna', city: 'Unawatuna', district: 'LK-31', phone: '0771234567, 0912234567',
    website: 'http://www.seaview.lk', emails: [{ email: 'info@seaview.lk', found_on: 'https://rainbowpages.lk/business/sea-view' }], socials: [] });
});

test('Rainbow Pages search: category pages read a few at a time, only the district asked for, then the websites', async () => {
  const t = await newTenant('Rainbow');
  rb.resetCache();
  const hotel = (i, town) => ({ id: `h${i}`, slug: `hotel-${i}`, title: `Hotel ${i}`, address: `No ${i} Beach Road ${town}`, telephone: '0771234567', email: `h${i}@hotel${i}.lk`, categorySlug: 'hotels' });
  const asked = [];
  rb.http.fetch = async (url) => {
    const u = new URL(url); asked.push(`${u.pathname.split('/').pop()} ${u.searchParams.get('categorySlug') || ''} ${u.searchParams.get('page') || ''}`.trim());
    if (u.pathname.endsWith('/Public/Categories')) return { ok: true, status: 200, json: async () => ({ success: true, data: CATS }) };
    const slug = u.searchParams.get('categorySlug'); const page = Number(u.searchParams.get('page'));
    const items = slug === 'hotels' ? Array.from({ length: page === 1 ? 100 : 3 }, (_, i) => hotel(page * 100 + i, i % 2 ? 'Galle' : 'Kandy')) : [hotel(900, 'Hikkaduwa')];
    return { ok: true, status: 200, json: async () => ({ success: true, data: { totalPages: slug === 'hotels' ? 2 : 1, items } }) };
  };
  const s = await t.api('post', '/lead-finder/searches').send({ category: 'hotels', area: 'LK-31', source: 'rainbow' });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  assert.equal(await lf.runLeadFinderTick({ force: true }), 'fetched');
  assert.deepEqual(asked, ['Categories', 'Listings hotels 1', 'Listings hotels 2', 'Listings hotel---galle 1'], 'page 2 only while page 1 was full; Hotel - Kandy is not read');
  const leads = (await t.api('get', '/lead-finder/leads')).body.items;
  assert.equal(leads.length, 52, '50 + 1 in Galle from the hotels pages, 1 from Hotel - Galle; the Kandy ones are left out');
  assert.ok(leads.every((l) => l.source === 'rainbow' && l.emails.length === 1));
  const o = (await t.api('get', '/lead-finder')).body;
  assert.equal(o.sources.rainbow, 'Rainbow Pages'); assert.equal(o.searches[0].found, 52);
  await lf.runLeadFinderTick({ force: true }); // nothing more to fetch; no websites to read
  assert.equal((await t.api('get', '/lead-finder')).body.searches[0].status, 'done');

  // Into contacts: the source is named, the mobile number kept.
  await t.api('post', '/lead-finder/leads/add').send({ ids: leads.slice(0, 1).map((l) => l.id) });
  const dbm = await import('../src/db/index.js');
  const c = await dbm.db('contacts').where({ org_id: t.org.id, source: 'lead_finder' }).first();
  assert.match(c.notes, /Rainbow Pages/); assert.equal(c.phone, '+94771234567');
});
