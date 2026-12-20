import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { teardown, setup, newTenant, addWebsite } from './helpers.js';

let c;
before(async () => { c = await setup(); });
after(teardown);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('hot lead alerts: a lead coming back, or a visitor on the pricing page again → app notification and Telegram group, once per half day', async () => {
  const t = await newTenant('Hot');
  const { db } = await import('../src/db/index.js');
  const { alertOutbox } = await import('../src/services/telegram.js');
  const site = (await addWebsite(t, 'possystem.lk', 'https://possystem.lk')).body.website;
  await db('integrations').insert({ id: 'hot-tg', org_id: t.org.id, type: 'telegram', is_active: true, website_id: null, config: JSON.stringify({ bot_token: '1:x', chat_id: '-100123' }), created_at: new Date().toISOString() });
  const session = (body, tok) => { const r = c.request.post(`/widget/v1/${site.widget_key}/session`); return (tok ? r.set('x-visitor-token', tok) : r).send(body); };
  const away = async (tok) => { const v = await db('visitors').where({ org_id: t.org.id }).orderBy('created_at', 'desc'); for (const x of v) await db('visitors').where({ id: x.id }).update({ last_seen_at: new Date(Date.now() - 3600000).toISOString() }); return tok; };
  const alerts = async () => { await wait(150); return db('notifications').where({ org_id: t.org.id }).where((q) => q.where('dedupe_key', 'like', 'hot:%').orWhere('dedupe_key', 'like', 'hotv:%')).orderBy('created_at'); };

  // A lead: first visit (when they share their details) is not an alert; coming back later is.
  const a = await session({ url: 'https://possystem.lk/?gclid=G1&utm_term=pos%20system', referrer: '', email: 'hot1@example.com', name: 'Nimal' });
  assert.equal((await alerts()).length, 0);
  await db('contacts').where({ org_id: t.org.id, email: 'hot1@example.com' }).update({ stage: 'quotation', deal_value: 95000 });
  await away(); await session({ url: 'https://possystem.lk/pricing', referrer: 'https://www.google.com/' }, a.body.visitor_token);
  let n = await alerts();
  assert.equal(n.length, 1);
  const p = JSON.parse(n[0].payload || '{}');
  assert.match(p.title || n[0].title, /Nimal is back on possystem\.lk/);
  assert.match(p.body || n[0].body, /Quotation sent · Rs 95,000\. Now on \/pricing/);
  assert.equal(alertOutbox.length, 1);
  assert.equal(alertOutbox[0].chat_id, '-100123');
  assert.match(alertOutbox[0].text, /<b>🔥 Nimal is back on possystem\.lk<\/b>/);
  // Same half day: no second alert. Pages inside the same visit: nothing.
  await session({ url: 'https://possystem.lk/features', referrer: 'https://possystem.lk/pricing' }, a.body.visitor_token);
  await away(); await session({ url: 'https://possystem.lk/', referrer: '' }, a.body.visitor_token);
  assert.equal((await alerts()).length, 1);
  assert.equal(alertOutbox.length, 1);

  // An unknown visitor: 3rd visit and on the pricing page → hot visitor. A plain page on the 3rd visit is not.
  const b = await session({ url: 'https://possystem.lk/', referrer: '' });
  await away(); await session({ url: 'https://possystem.lk/blog', referrer: '' }, b.body.visitor_token);
  await away(); await session({ url: 'https://possystem.lk/about', referrer: '' }, b.body.visitor_token);
  assert.equal((await alerts()).length, 1);
  await session({ url: 'https://possystem.lk/pricing', referrer: 'https://possystem.lk/about' }, b.body.visitor_token);
  n = await alerts();
  assert.equal(n.length, 2);
  assert.match(JSON.stringify(n[1]), /Hot visitor on possystem\.lk/);
  assert.match(JSON.stringify(n[1]), /3rd visit, now on \/pricing/);
  assert.equal(alertOutbox.length, 2);

  // Won customers coming back are not leads; the rule can be turned off.
  await db('contacts').where({ org_id: t.org.id, email: 'hot1@example.com' }).update({ stage: 'won' });
  await db('notifications').where({ org_id: t.org.id }).delete(); alertOutbox.length = 0;
  await away(); await session({ url: 'https://possystem.lk/', referrer: '' }, a.body.visitor_token);
  assert.equal((await alerts()).length, 0);
  assert.equal((await t.api('put', '/sales-automation').send({ hot_alerts: false })).status, 200);
  const d = await session({ url: 'https://possystem.lk/', referrer: '' });
  for (let i = 0; i < 4; i++) { await away(); await session({ url: 'https://possystem.lk/pricing', referrer: '' }, d.body.visitor_token); }
  assert.equal((await alerts()).length, 0);
  assert.equal(alertOutbox.length, 0);
});

test('lead score: a quotation lead who is on the website now, opened pricing and wrote today scores hot; a quiet new lead is cold; won / lost get no score', async () => {
  const t = await newTenant('Score');
  const { db } = await import('../src/db/index.js');
  const site = (await addWebsite(t, 'possystem.lk', 'https://possystem.lk')).body.website;
  const org = t.org.id; const nowIso = new Date().toISOString(); const old = new Date(Date.now() - 40 * 86400000).toISOString();
  const base = { org_id: org, tags: '[]', attributes: '{}' };
  await db('contacts').insert([
    { ...base, id: 'sc1', name: 'Hot one', stage: 'quotation', deal_value: 95000, source: 'google_ads', created_at: old },
    { ...base, id: 'sc2', name: 'Cold one', stage: 'new', created_at: old },
    { ...base, id: 'sc3', name: 'Quiet quote', stage: 'quotation', created_at: old },
    { ...base, id: 'sc4', name: 'Bought', stage: 'won', won_at: nowIso, created_at: old },
  ]);
  await db('visitors').insert([
    { id: 'sv1', org_id: org, website_id: site.id, contact_id: 'sc1', token_hash: 'sc-1', visits: 4, last_seen_at: nowIso, created_at: old },
    { id: 'sv3', org_id: org, website_id: site.id, contact_id: 'sc3', token_hash: 'sc-3', visits: 1, last_seen_at: old, created_at: old },
  ]);
  await db('visits').insert([
    { id: 'svv1', org_id: org, website_id: site.id, visitor_id: 'sv1', source: 'google_ads', landing_url: 'https://possystem.lk/pricing', created_at: nowIso },
    { id: 'svv2', org_id: org, website_id: site.id, visitor_id: 'sv1', source: 'direct', landing_url: 'https://possystem.lk/contact-us', created_at: nowIso },
  ]);
  await db('conversations').insert({ id: 'scv1', org_id: org, website_id: site.id, contact_id: 'sc1', status: 'open', channel: 'whatsapp', created_at: nowIso });
  await db('messages').insert({ id: 'scm1', conversation_id: 'scv1', org_id: org, sender_type: 'visitor', body: 'ok send the invoice', created_at: nowIso });
  const p = (await t.api('get', '/pipeline')).body;
  const all = Object.values(p.stages).flatMap((s) => s.contacts);
  const sc = (id) => all.find((c) => c.id === id).lead_score;
  assert.equal(sc('sc1').label, 'hot');
  assert.ok(sc('sc1').score >= 80, `hot score ${sc('sc1').score}`);
  assert.ok(sc('sc1').reasons.includes('opened pricing / contact pages 2×'));
  assert.ok(sc('sc1').reasons.includes('on the website in the last 24 hours'));
  assert.equal(sc('sc2').label, 'cold');
  assert.ok(sc('sc3').reasons.includes('quiet for over 2 weeks'));
  assert.ok(sc('sc3').score < sc('sc1').score);
  assert.equal(sc('sc4'), null);
});
