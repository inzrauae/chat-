import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, newTenant, subscribe, addWebsite } from './helpers.js';

let c; let lf; let ap; let ec; let ses; let mb;
before(async () => {
  c = await setup();
  lf = await import('../src/services/leadfinder.js'); ap = await import('../src/services/leadautopilot.js');
  ec = await import('../src/services/emailcampaigns.js'); ses = await import('../src/services/ses.js'); mb = await import('../src/services/emailinbox.js');
});
after(teardown);

// A pretend OpenStreetMap: 12 hardware shops with an email (short names: no website to guess), one already a customer,
// one that unsubscribed, one with no email; pharmacies: one shop.
function fakeOsm() {
  const queries = [];
  lf.http.fetch = async (url, opts) => {
    const q = decodeURIComponent(String(opts.body)); queries.push(q);
    const hw = /hardware/.test(q);
    const elements = hw ? [
      { type: 'node', id: 200, tags: { name: 'Old Co', shop: 'hardware', email: 'old@x.example' } },
      { type: 'node', id: 201, tags: { name: 'Gone', shop: 'hardware', email: 'gone@x.example' } },
      ...Array.from({ length: 12 }, (_, i) => ({ type: 'node', id: 100 + i, tags: { name: `HW ${i}`, shop: 'hardware', email: `shop${i}@hw.example` } })),
      { type: 'node', id: 202, tags: { name: 'NoMl', shop: 'hardware', phone: '0771234567' } },
    ] : [{ type: 'node', id: 300, tags: { name: 'Pharm', amenity: 'pharmacy', email: 'rx@ph.example' } }];
    return { ok: true, status: 200, json: async () => ({ elements }) };
  };
  lf.http.get = async () => { throw new Error('offline'); };
  return queries;
}
async function finishSearches() { for (let i = 0; i < 10; i++) await lf.runLeadFinderTick({ force: true }); }

test('lead autopilot: searches each type × district, queues new businesses with an email (daily limit, customers / unsubscribed skipped), sends only through Amazon SES, stays open', async () => {
  const t = await newTenant('Autopilot');
  await subscribe(t, 'business');
  const queries = fakeOsm();
  const box = await t.api('post', '/mailboxes').send({ email: 'contact@pos.example', password: 'secret-pass', display_name: 'POSSystem.lk' });
  assert.equal(box.status, 201, JSON.stringify(box.body));
  assert.equal((await t.api('post', '/contacts').send({ name: 'Old Customer', email: 'old@x.example', stage: 'won' })).status, 201);
  assert.equal((await t.api('post', '/contacts').send({ name: 'Gone', email: 'gone@x.example' })).status, 201);
  await c.db('contacts').where({ org_id: t.org.id, email: 'gone@x.example' }).update({ email_opt_out: true });

  const bad = await t.api('post', '/lead-autopilot').send({ categories: ['nope'], areas: ['LK-21'], source: 'osm', mailbox_id: box.body.id, subject: 'Hi', body: 'x' });
  assert.equal(bad.status, 400, 'business type checked');
  const made = await t.api('post', '/lead-autopilot').send({ name: 'POS to shops', categories: ['hardware', 'pharmacies'], areas: ['LK-21'], source: 'osm', mailbox_id: box.body.id,
    subject: 'A better till for {business}', body: 'Dear {business} team,\n\nOur POS…', per_day: 10, per_hour: 100 });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.id;
  assert.equal(made.body.status, 'running'); assert.equal(made.body.stats.round.total_pairs, 2);
  assert.equal((await t.api('get', '/email-campaigns')).body.items.length, 0, 'its campaign is not on the Email campaigns page');

  // 1st step: the first search starts (hardware · Kandy), tied to the autopilot.
  await ap.runLeadAutopilotTick();
  let searches = await c.db('lead_searches').where({ org_id: t.org.id });
  assert.equal(searches.length, 1); assert.equal(searches[0].autopilot_id, id); assert.equal(searches[0].category, 'hardware'); assert.equal(searches[0].area, 'LK-21');
  await ap.runLeadAutopilotTick();
  assert.equal((await c.db('lead_searches').where({ org_id: t.org.id })).length, 1, 'one search at a time');
  await finishSearches();
  assert.match(queries[0], /LK-21/);

  // 2nd step: the next search starts, and 10 (the daily limit) businesses are queued; the customer and the unsubscribed address are skipped.
  await ap.runLeadAutopilotTick();
  searches = await c.db('lead_searches').where({ org_id: t.org.id }).orderBy('created_at');
  assert.equal(searches.length, 2); assert.equal(searches[1].category, 'pharmacies');
  let o = (await t.api('get', `/lead-autopilot/${id}`)).body;
  assert.equal(o.stats.queued, 10, JSON.stringify(o.stats));
  assert.equal(o.stats.skipped.skipped_customer, 1); assert.equal(o.stats.skipped.skipped_unsubscribed, 1);
  assert.equal(o.stats.found, 15); assert.equal(o.stats.with_email, 14);
  const contacts = await c.db('contacts').where({ org_id: t.org.id, source: 'lead_finder' });
  assert.equal(contacts.length, 10, 'queued businesses became contacts');

  // Without Amazon SES nothing is sent: the campaign waits.
  ses.testOutbox.length = 0; mb.testOutbox.length = 0;
  await ec.runEmailCampaignTick();
  assert.equal(ses.testOutbox.length + mb.testOutbox.length, 0, 'never through the mailbox server');
  o = (await t.api('get', `/lead-autopilot/${id}`)).body;
  assert.match(o.stats.campaign.last_error, /Amazon SES/);

  // SES for another domain only: the mailbox's domain (pos.example) is not verified there, so still nothing is sent.
  assert.equal((await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', password: 'smtp-secret-pw', domains: 'other.example' })).status, 200);
  await ec.runEmailCampaignTick();
  assert.equal(ses.testOutbox.length + mb.testOutbox.length, 0, 'not through SES for an unverified domain, nor the mailbox server');
  assert.match((await t.api('get', `/lead-autopilot/${id}`)).body.stats.campaign.last_error, /for pos\.example/);
  assert.equal((await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', domains: 'other.example, pos.example' })).status, 200);
  await ec.runEmailCampaignTick();
  assert.equal(ses.testOutbox.length, 10); assert.equal(mb.testOutbox.length, 0);
  const m = ses.testOutbox.find((x) => x.to.address === 'shop0@hw.example');
  assert.equal(m.subject, 'A better till for HW 0'); assert.equal(m.from.address, 'contact@pos.example');
  assert.match(m.headers['List-Unsubscribe'], /\/unsubscribe\//);
  await ec.runEmailCampaignTick();
  o = (await t.api('get', `/lead-autopilot/${id}`)).body;
  assert.equal(o.stats.campaign.status, 'sending', 'stays open for the next businesses'); assert.equal(o.stats.campaign.last_error, null);
  assert.equal(o.stats.sent, 10); assert.equal(o.stats.sent_24h, 10);

  // The daily limit holds the other 3 back (2 hardware shops and the pharmacy).
  await finishSearches(); await ap.runLeadAutopilotTick();
  assert.equal((await t.api('get', `/lead-autopilot/${id}`)).body.stats.queued, 0);
  const day = new Date(Date.now() - 25 * 3600000).toISOString();
  await c.db('email_campaign_recipients').where({ campaign_id: o.stats.campaign.id }).update({ created_at: day }); // a day later
  await ap.runLeadAutopilotTick();
  o = (await t.api('get', `/lead-autopilot/${id}`)).body;
  assert.equal(o.stats.queued, 3);
  assert.equal(o.stats.round.done_pairs, 2); assert.ok(o.stats.round.done_at, 'round finished'); assert.ok(o.stats.round.next_round_at);

  // A reply from one of the businesses is counted.
  const contact = await c.db('contacts').where({ org_id: t.org.id, email: 'shop0@hw.example' }).first();
  const web = await c.db('websites').where({ org_id: t.org.id }).first();
  const later = new Date(Date.now() + 1000).toISOString();
  await c.db('visitors').insert({ id: 'v-reply', org_id: t.org.id, website_id: web.id, token_hash: 'tok-reply', email: 'Shop0@hw.example', contact_id: contact.id, created_at: later });
  await c.db('conversations').insert({ id: 'cv-reply', org_id: t.org.id, website_id: web.id, visitor_id: 'v-reply', status: 'open', channel: 'email', created_at: later });
  await c.db('messages').insert({ id: 'm-reply', org_id: t.org.id, conversation_id: 'cv-reply', sender_type: 'visitor', body: 'How much?', created_at: later });
  const dash = (await t.api('get', '/lead-autopilot')).body;
  assert.equal(dash.ses.configured, true); assert.equal(dash.autopilots.length, 1);
  assert.equal(dash.totals.replies, 1); assert.equal(dash.totals.sent, 10);
  assert.equal(dash.daily.length, 14); assert.equal(dash.daily[13].sent, 10);
  const act = (await t.api('get', `/lead-autopilot/${id}/activity?filter=emailed`)).body.items;
  assert.equal(act.length, 13);
  const a0 = act.find((x) => x.email === 'shop0@hw.example');
  assert.equal(a0.send.status, 'sent'); assert.equal(a0.replied, true); assert.equal(a0.outreach_label, 'Emailed');
  assert.equal((await t.api('get', `/lead-autopilot/${id}/activity?filter=skipped`)).body.items.length, 2);

  // Pause stops the sending; resume carries on; the Lead finder page shows its searches.
  assert.equal((await t.api('post', `/lead-autopilot/${id}/pause`)).body.stats.campaign.status, 'paused');
  ses.testOutbox.length = 0; await ec.runEmailCampaignTick(); assert.equal(ses.testOutbox.length, 0);
  assert.equal((await t.api('post', `/lead-autopilot/${id}/resume`)).body.stats.campaign.status, 'sending');
  await ec.runEmailCampaignTick(); assert.equal(ses.testOutbox.length, 3);
  assert.ok((await t.api('get', '/lead-finder')).body.searches.every((s) => s.autopilot_id === id));

  // Another autopilot never emails an address the first one emailed.
  const two = await t.api('post', '/lead-autopilot').send({ categories: ['electronics'], areas: ['LK-11'], source: 'osm', mailbox_id: box.body.id, subject: 'SMS for {business}', body: 'Hello' });
  assert.equal(two.status, 201, JSON.stringify(two.body));
  await ap.runLeadAutopilotTick();
  const s2 = await c.db('lead_searches').where({ autopilot_id: two.body.id }).first();
  await c.db('found_leads').insert({ id: 'dup-lead', org_id: t.org.id, search_id: s2.id, source: 'osm', source_ref: 'node/999', name: 'HW 0 again', category: 'electronics',
    emails: JSON.stringify([{ email: 'shop0@hw.example' }]), status: 'new', crawled_at: new Date().toISOString(), created_at: new Date().toISOString() });
  await ap.runLeadAutopilotTick();
  assert.equal((await c.db('found_leads').where({ id: 'dup-lead' }).first()).outreach, 'skipped_emailed');

  // Delete: the campaign is cancelled but kept (its addresses stay "already emailed").
  const campId = o.stats.campaign.id;
  assert.equal((await t.api('post', `/lead-autopilot/${id}/delete`)).status, 200);
  assert.equal((await c.db('email_campaigns').where({ id: campId }).first()).status, 'cancelled');
  assert.equal((await t.api('get', `/lead-autopilot/${id}`)).status, 404);
  assert.equal((await t.api('get', '/lead-autopilot')).body.autopilots.length, 1);
});

test('lead autopilot: a designed email is kept as the campaign body; editing the business types starts the list again', async () => {
  const t = await newTenant('AutoDesign');
  await subscribe(t, 'business');
  fakeOsm();
  const box = await t.api('post', '/mailboxes').send({ email: 'contact@possystem.lk', password: 'secret-pass', display_name: 'POSSystem.lk' });
  const html = '<!DOCTYPE html><html><body><table><tr><td>Hi {name}, see our POS</td></tr></table></body></html>';
  const made = await t.api('post', '/lead-autopilot').send({ categories: ['hardware'], areas: ['LK', 'LK-21'], source: 'osm', mailbox_id: box.body.id, design: 'possystem', subject: '{name}, run your shop', body: html, start: false });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.areas, ['LK'], 'All Sri Lanka stands alone');
  assert.equal(made.body.status, 'paused');
  const camp = await c.db('email_campaigns').where({ id: made.body.campaign_id }).first();
  assert.equal(camp.body, html); assert.equal(camp.status, 'paused');
  await ap.runLeadAutopilotTick();
  assert.equal((await c.db('lead_searches').where({ org_id: t.org.id })).length, 0, 'a paused autopilot does nothing');
  assert.equal((await t.api('post', `/lead-autopilot/${made.body.id}/resume`)).status, 200);
  await ap.runLeadAutopilotTick();
  assert.equal((await c.db('lead_searches').where({ org_id: t.org.id, status: 'running' })).length, 1);
  const ed = await t.api('put', `/lead-autopilot/${made.body.id}`).send({ categories: ['pharmacies', 'bakeries'], areas: ['LK-11'], source: 'osm', mailbox_id: box.body.id, subject: 'New subject', body: html, per_hour: 200 });
  assert.equal(ed.status, 200, JSON.stringify(ed.body));
  assert.equal(ed.body.state.next, 0); assert.equal(ed.body.stats.round.total_pairs, 2);
  assert.equal((await c.db('lead_searches').where({ org_id: t.org.id, status: 'running' })).length, 0, 'the old search stopped');
  const camp2 = await c.db('email_campaigns').where({ id: made.body.campaign_id }).first();
  assert.equal(camp2.subject, 'New subject'); assert.equal(camp2.per_hour, 200);
});

test('lead autopilot: also emails the businesses found in Lead finder by hand (same business types, any district), each once; not if switched off or already emailed by a campaign', async () => {
  const t = await newTenant('AutoManual');
  await subscribe(t, 'business');
  fakeOsm();
  await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', password: 'pw', domains: 'pos.example' });
  const box = (await t.api('post', '/mailboxes').send({ email: 'contact@pos.example', password: 'secret-pass' })).body;
  const at = new Date().toISOString();
  await c.db('lead_searches').insert({ id: 'hand-1', org_id: t.org.id, category: 'hardware', area: 'LK-31', source: 'osm', status: 'done', created_at: at, updated_at: at });
  const lead = (id, name, email, crawled = true) => ({ id, org_id: t.org.id, search_id: 'hand-1', source: 'osm', source_ref: `node/${id}`, name, category: 'hardware',
    emails: JSON.stringify([{ email }]), status: 'new', crawled_at: crawled ? at : null, created_at: at });
  await c.db('found_leads').insert([lead('m1', 'Galle Hardware', 'galle@hand.example'), lead('m2', 'Mailed Before', 'mailed@hand.example'), lead('m3', 'Still Reading', 'later@hand.example', false)]);
  await c.db('lead_searches').insert({ id: 'hand-2', org_id: t.org.id, category: 'pharmacies', area: 'LK-31', source: 'osm', status: 'done', created_at: at, updated_at: at });
  await c.db('found_leads').insert({ ...lead('m4', 'Galle Pharmacy', 'rx@hand.example'), search_id: 'hand-2' });
  // A campaign made by hand already emailed one of them.
  await t.api('post', '/contacts').send({ name: 'Mailed Before', email: 'mailed@hand.example', stage: 'interested' });
  const old = (await t.api('post', '/email-campaigns').send({ mailbox_id: box.id, subject: 'Hi', body: 'x', stages: ['interested'], start: true })).body;
  ec._clearHolds(); await ec.runEmailCampaignTick();
  assert.equal((await c.db('email_campaign_recipients').where({ campaign_id: old.id }).first()).status, 'sent');

  const off = (await t.api('post', '/lead-autopilot').send({ categories: ['hardware'], areas: ['LK-11'], source: 'osm', mailbox_id: box.id, subject: 'Hi {business}', body: 'POS', use_manual: false })).body;
  assert.equal(off.use_manual, false);
  await ap.runLeadAutopilotTick(); await ap.runLeadAutopilotTick();
  assert.equal((await c.db('found_leads').where({ id: 'm1' }).first()).outreach, null, 'switched off: hand-found businesses are left alone');
  await t.api('post', `/lead-autopilot/${off.id}/delete`);

  const on = (await t.api('post', '/lead-autopilot').send({ categories: ['hardware'], areas: ['LK-11'], source: 'osm', mailbox_id: box.id, subject: 'Hi {business}', body: 'POS' })).body;
  assert.equal(on.use_manual, true, 'on by default');
  await ap.runLeadAutopilotTick();
  const m = Object.fromEntries((await c.db('found_leads').whereIn('id', ['m1', 'm2', 'm3', 'm4'])).map((l) => [l.id, l]));
  assert.equal(m.m1.outreach, 'queued'); assert.equal(m.m1.autopilot_id, on.id, 'a hardware shop found by hand in another district is emailed');
  assert.equal(m.m2.outreach, 'skipped_emailed', 'already emailed by a campaign');
  assert.equal(m.m3.outreach, null, 'waits until its website is read');
  assert.equal(m.m4.outreach, null, 'another business type is not this autopilot\'s');
  const o = (await t.api('get', `/lead-autopilot/${on.id}`)).body;
  assert.equal(o.stats.from_lead_finder, 1); assert.equal(o.stats.queued, 1);
  const act = (await t.api('get', `/lead-autopilot/${on.id}/activity?filter=emailed`)).body.items;
  assert.ok(act.some((x) => x.name === 'Galle Hardware' && x.by_hand && /from Lead finder/.test(x.search)));
  // A second autopilot for the same type does not take it again.
  const two = (await t.api('post', '/lead-autopilot').send({ categories: ['hardware'], areas: ['LK-21'], source: 'osm', mailbox_id: box.id, subject: 'Again', body: 'POS' })).body;
  await ap.runLeadAutopilotTick();
  assert.equal((await c.db('found_leads').where({ id: 'm1' }).first()).autopilot_id, on.id);
  assert.equal((await t.api('get', `/lead-autopilot/${two.id}`)).body.stats.from_lead_finder, 0);
});

test('lead autopilot: new leads from your website are emailed an hour after they came in, once; older leads, customers, unsubscribed, other websites and anyone already emailed are left out', async () => {
  const t = await newTenant('AutoWeb');
  await subscribe(t, 'business');
  fakeOsm();
  await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', password: 'pw', domains: 'pos.example' });
  const box = (await t.api('post', '/mailboxes').send({ email: 'contact@pos.example', password: 'secret-pass' })).body;
  const site = (await addWebsite(t, 'POS site', 'https://pos.example')).body.website; const other = (await addWebsite(t, 'SMS site', 'https://sms.example')).body.website;
  assert.ok(site.id && other.id);
  const before = new Date(Date.now() - 5 * 3600000).toISOString();
  await c.db('contacts').insert({ id: 'w-old', org_id: t.org.id, website_id: site.id, name: 'Old Lead', email: 'old@web.example', source: 'organic', stage: 'new', created_at: before, updated_at: before });
  const made = (await t.api('post', '/lead-autopilot').send({ categories: ['hardware'], areas: ['LK-11'], source: 'osm', mailbox_id: box.id, subject: 'Hi {name}', body: 'POS', web_leads: site.id, use_manual: false })).body;
  assert.equal(made.web_leads, site.id); assert.ok(made.web_leads_since);
  const since = made.web_leads_since;
  const add = (id, extra) => c.db('contacts').insert({ id, org_id: t.org.id, website_id: site.id, name: id, stage: 'new', source: 'direct', created_at: since, updated_at: since, ...extra });
  await add('w-new', { name: 'Nimal Perera', email: 'Nimal@Web.example' });
  await add('w-won', { email: 'won@web.example', stage: 'won' });
  await add('w-unsub', { email: 'unsub@web.example', email_opt_out: true });
  await add('w-other', { email: 'other@web.example', website_id: other.id });
  await add('w-lf', { email: 'lf@web.example', source: 'lead_finder' });
  await add('w-noemail', { email: null });

  await ap.runLeadAutopilotTick();
  const camp = made.campaign_id;
  assert.equal((await c.db('email_campaign_recipients').where({ campaign_id: camp })).length, 0, 'not yet: they came in less than an hour ago');
  await c.db('contacts').where({ org_id: t.org.id }).whereNot({ id: 'w-old' }).update({ created_at: new Date(Date.now() - 2 * 3600000).toISOString() });
  await c.db('lead_autopilots').where({ id: made.id }).update({ web_leads_since: new Date(Date.now() - 3 * 3600000).toISOString() }); // switched on 3 hours ago; the old lead came in 5 hours ago
  await ap.runLeadAutopilotTick(); await ap.runLeadAutopilotTick();
  const rec = await c.db('email_campaign_recipients').where({ campaign_id: camp });
  assert.deepEqual(rec.map((r) => r.email).sort(), ['nimal@web.example'], 'only the new lead from this website, once');
  assert.equal((await t.api('get', `/lead-autopilot/${made.id}`)).body.stats.from_websites, 1);

  // Switched to every website: the other website's lead too, and nobody twice.
  await t.api('put', `/lead-autopilot/${made.id}`).send({ categories: ['hardware'], areas: ['LK-11'], source: 'osm', mailbox_id: box.id, subject: 'Hi {name}', body: 'POS', web_leads: '*', use_manual: false });
  await ap.runLeadAutopilotTick();
  assert.deepEqual((await c.db('email_campaign_recipients').where({ campaign_id: camp })).map((r) => r.email).sort(), ['nimal@web.example', 'other@web.example']);
  assert.equal((await t.api('put', `/lead-autopilot/${made.id}`).send({ categories: ['hardware'], areas: ['LK-11'], source: 'osm', mailbox_id: box.id, subject: 'x', body: 'POS', web_leads: 'not-mine' })).status, 400);

  // Also those already in Contacts: the old lead and the customer too; still never the unsubscribed, Lead finder contacts or anyone twice.
  const all = await t.api('put', `/lead-autopilot/${made.id}`).send({ categories: ['hardware'], areas: ['LK-11'], source: 'osm', mailbox_id: box.id, subject: 'Hi {name}', body: 'POS', web_leads: '*', web_leads_all: true, use_manual: false });
  assert.equal(all.body.web_leads_all, true);
  await ap.runLeadAutopilotTick(); await ap.runLeadAutopilotTick();
  assert.deepEqual((await c.db('email_campaign_recipients').where({ campaign_id: camp })).map((r) => r.email).sort(), ['nimal@web.example', 'old@web.example', 'other@web.example', 'won@web.example']);
});

test('lead autopilot: website visitors go before found businesses when the day has little room left, and only if their email is real', async () => {
  const t = await newTenant('AutoWebFirst');
  await subscribe(t, 'business');
  fakeOsm();
  await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', password: 'pw', domains: 'pos.example' });
  const box = (await t.api('post', '/mailboxes').send({ email: 'contact@pos.example', password: 'secret-pass' })).body;
  const site = (await addWebsite(t, 'POS site', 'https://pos.example')).body.website;
  const made = (await t.api('post', '/lead-autopilot').send({ categories: ['hardware'], areas: ['LK-11'], source: 'osm', mailbox_id: box.id, subject: 'Hi {name}', body: 'POS', web_leads: '*', web_leads_all: true, per_day: 10 })).body;
  const camp = made.campaign_id; const at = new Date().toISOString(); const old = new Date(Date.now() - 2 * 3600000).toISOString();
  // 9 of today's 10 are used; a found business and two visitors (one with a fake address) want the last place.
  await c.db('email_campaign_recipients').insert(Array.from({ length: 9 }, (_, i) => ({ id: `wf${i}`, org_id: t.org.id, campaign_id: camp, email: `wf${i}@ok.example`, name: 'B', status: 'sent', created_at: at })));
  await c.db('lead_searches').insert({ id: 'wf-s', org_id: t.org.id, autopilot_id: made.id, category: 'hardware', area: 'LK-11', source: 'osm', status: 'done', created_at: old, updated_at: old });
  await c.db('found_leads').insert({ id: 'wf-l', org_id: t.org.id, search_id: 'wf-s', source: 'osm', source_ref: 'wf-1', name: 'Shop', status: 'new', emails: JSON.stringify([{ email: 'shop@ok.example' }]), crawled_at: old, created_at: old });
  const add = (id, email) => c.db('contacts').insert({ id, org_id: t.org.id, website_id: site.id, name: id, stage: 'new', source: 'direct', email, created_at: old, updated_at: old });
  await add('wf-fake', 'someone@nomx-fake.example'); await add('wf-real', 'visitor@web.example');
  await ap.runLeadAutopilotTick(); await ap.runLeadAutopilotTick();
  const rows = (await c.db('email_campaign_recipients').where({ campaign_id: camp }).whereNot('id', 'like', 'wf%')).map((r) => r.email);
  assert.deepEqual(rows, ['visitor@web.example'], 'the real visitor gets the last place; the fake one and the business do not');
});

test('website chat: an email typed in a message is saved on the visitor and on the contact they already have', async () => {
  const chat = await import('../src/services/chat.js');
  assert.equal(chat.typedEmail('my mail is Nimal.P@Web.example.'), 'nimal.p@web.example');
  assert.equal(chat.typedEmail('a@x.example or b@x.example'), null);
  assert.equal(chat.typedEmail('price?'), null);
  const t = await newTenant('TypedMail');
  await subscribe(t, 'business');
  const site = await c.db('websites').where({ id: (await addWebsite(t, 'POS site', 'https://pos.example')).body.website.id }).first();
  const at = new Date().toISOString();
  await c.db('visitors').insert({ id: 'tm-v', org_id: t.org.id, website_id: site.id, token_hash: 'tm-hash', name: 'Nimal', page_views: 0, visits: 0, last_seen_at: at, created_at: at });
  let v = await chat.updateVisitorIdentity(await c.db('visitors').where({ id: 'tm-v' }).first(), { phone: '+94771234567' });
  const contact = v.contact_id;
  await chat.visitorMessage(site, v, { body: 'send it to nimal@web.example please' });
  v = await c.db('visitors').where({ id: 'tm-v' }).first();
  assert.equal(v.email, 'nimal@web.example'); assert.equal(v.contact_id, contact);
  assert.equal((await c.db('contacts').where({ id: contact }).first()).email, 'nimal@web.example');
  await chat.visitorMessage(site, v, { body: 'my friend is other@web.example' });
  assert.equal((await c.db('visitors').where({ id: 'tm-v' }).first()).email, 'nimal@web.example', 'kept');
});

test('website chat: a typed email is not saved when it is the business\'s own address or already another contact\'s', async () => {
  const chat = await import('../src/services/chat.js');
  const t = await newTenant('TypedMail2');
  await subscribe(t, 'business');
  const site = await c.db('websites').where({ id: (await addWebsite(t, 'POS site', 'https://www.pos.example')).body.website.id }).first();
  await t.api('post', '/mailboxes').send({ email: 'contact@shop.example', password: 'secret-pass' });
  (await t.api('post', '/contacts').send({ name: 'Real Customer', email: 'boss@cust.example', stage: 'won' })).body;
  const at = new Date().toISOString();
  await c.db('visitors').insert({ id: 'tm2-v', org_id: t.org.id, website_id: site.id, token_hash: 'tm2-hash', page_views: 0, visits: 0, last_seen_at: at, created_at: at });
  const v = () => c.db('visitors').where({ id: 'tm2-v' }).first();
  await chat.visitorMessage(site, await v(), { body: 'is sales@pos.example your email?' });
  await chat.visitorMessage(site, await v(), { body: 'I wrote to contact@shop.example yesterday' });
  await chat.visitorMessage(site, await v(), { body: 'my boss is boss@cust.example' });
  const after = await v();
  assert.equal(after.email, null, 'none of them saved'); assert.equal(after.contact_id, null);
  assert.equal((await c.db('conversations').where({ visitor_id: 'tm2-v' }).first()).contact_id, null, 'the chat is not filed under the real customer');
});

test('lead autopilot: an address whose domain has no mail server is not sent to; at 5% bounces (since it last started) it pauses itself, and Resume starts counting again', async () => {
  const t = await newTenant('AutoBounce');
  await subscribe(t, 'business');
  fakeOsm();
  await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', password: 'pw', domains: 'pos.example' });
  const box = (await t.api('post', '/mailboxes').send({ email: 'contact@pos.example', password: 'secret-pass' })).body;
  const made = (await t.api('post', '/lead-autopilot').send({ categories: ['hardware'], areas: ['LK-11'], source: 'osm', mailbox_id: box.id, subject: 'Hi', body: 'POS', use_manual: false, start: false })).body;
  await t.api('post', `/lead-autopilot/${made.id}/resume`);
  const camp = made.campaign_id; const at = new Date().toISOString();
  const rows = Array.from({ length: 41 }, (_, i) => ({ id: `b${i}`, org_id: t.org.id, campaign_id: camp, email: i === 40 ? 'x@nomx-dead.example' : `p${i}@ok.example`, name: 'B', status: 'queued', created_at: at }));
  await c.db('email_campaign_recipients').insert(rows);
  ses.testOutbox.length = 0; ec._clearHolds();
  for (let i = 0; i < 6; i++) { ec._clearHolds(); await ec.runEmailCampaignTick(); }
  const dead = await c.db('email_campaign_recipients').where({ id: 'b40' }).first();
  assert.equal(dead.status, 'failed'); assert.match(dead.error, /no mail server/);
  assert.ok(!ses.testOutbox.some((m) => /nomx/.test(m.to.address || m.to)), 'never sent');
  assert.equal(ses.testOutbox.filter((m) => /@ok\.example$/.test(m.to.address || m.to)).length, 40);

  // 1 permanent bounce of 40 (2.5%): keeps going. 2 of 40 (5%): pauses itself.
  await c.db('email_campaign_recipients').where({ id: 'b0' }).update({ bounced_at: at, bounce_type: 'permanent' });
  await c.db('email_campaign_recipients').where({ id: 'b1' }).update({ bounced_at: at, bounce_type: 'temporary' });
  await ap.runLeadAutopilotTick();
  assert.equal((await c.db('lead_autopilots').where({ id: made.id }).first()).status, 'running');
  await c.db('email_campaign_recipients').where({ id: 'b2' }).update({ complained_at: at });
  await ap.runLeadAutopilotTick();
  const p = (await t.api('get', `/lead-autopilot/${made.id}`)).body;
  assert.equal(p.status, 'paused'); assert.match(p.last_error, /Paused by itself: 5% .*2 of 40/);
  assert.equal(p.stats.campaign.status, 'paused', 'its sending stopped too');
  // Resume: the earlier bounces no longer count.
  assert.equal((await t.api('post', `/lead-autopilot/${made.id}/resume`)).body.status, 'running');
  await ap.runLeadAutopilotTick();
  assert.equal((await c.db('lead_autopilots').where({ id: made.id }).first()).status, 'running');
});

test('email verification: placeholders, typos, throw-away services, no mail server and missing mailboxes are invalid; catch-all domains cannot be confirmed; "try later" is unknown', async () => {
  const v = await import('../src/lib/emailverify.js'); v._resetVerify();
  const st = async (e) => (await v.checkEmail(e)).status;
  assert.equal(await st('sales@shop.example'), 'valid');
  assert.equal(await st('not an email'), 'invalid');
  assert.equal(await st('you@example.com'), 'invalid', 'placeholder');
  assert.equal(await st('logo@2x.png'), 'invalid', 'an image name');
  assert.equal(await st('noreply@shop.example'), 'invalid');
  assert.match((await v.checkEmail('kamal@gmial.com')).reason, /kamal@gmail\.com/);
  assert.equal(await st('x@mailinator.com'), 'invalid', 'throw-away');
  assert.match((await v.checkEmail('a@nomx-shop.example')).reason, /no mail server/);
  assert.match((await v.checkEmail('nobox1@shop.example')).reason, /does not exist/);
  assert.equal(await st('anyone@catchall-shop.example'), 'risky');
  assert.equal(await st('a@greylist-shop.example'), 'unknown');
  // Stored and reused; "unknown" counts its tries.
  const first = await v.verifyEmail('a@greylist-two.example'); assert.equal(first.tries, 1); assert.equal(first.fresh, true);
  assert.equal((await v.verifyEmail('a@greylist-two.example')).fresh, false, 'asked again only after a while');
  assert.equal((await v.verifyEmail('Sales@Shop.example')).status, 'valid');
  assert.equal((await c.db('email_verifications').where({ email: 'sales@shop.example' }).first()).status, 'valid');
  // Several mail servers in a row that cannot be reached: this server's port 25 is blocked.
  for (let i = 0; i < 4; i++) await v.checkEmail(`a@noport-${i}.example`);
  assert.equal(v.port25Blocked(), true);
  const b = await v.verifyEmail('a@fine-later.example'); assert.equal(b.status, 'unknown'); assert.equal(b.tries, 0, 'not counted as a try'); assert.equal(b.blocked, true);
  v._resetVerify();
});

test('lead autopilot: emails verified addresses only (the first one that exists), skips businesses whose addresses do not exist or cannot be confirmed, asks again later when there is no answer, and waits while port 25 is blocked', async () => {
  const v = await import('../src/lib/emailverify.js'); v._resetVerify();
  const t = await newTenant('AutoVerify');
  await subscribe(t, 'business');
  fakeOsm();
  await t.api('put', '/email-ses').send({ region: 'ap-south-1', username: 'AKIAGOOD', password: 'pw', domains: 'pos.example' });
  const box = (await t.api('post', '/mailboxes').send({ email: 'contact@pos.example', password: 'secret-pass' })).body;
  const at = new Date().toISOString();
  await c.db('lead_searches').insert({ id: 'ver-1', org_id: t.org.id, category: 'bakeries', area: 'LK-31', source: 'osm', status: 'done', created_at: at, updated_at: at });
  const lead = (id, name, emails) => ({ id, org_id: t.org.id, search_id: 'ver-1', source: 'osm', source_ref: `node/${id}`, name, category: 'bakeries',
    emails: JSON.stringify(emails.map((email) => ({ email, found_on: 'https://x.example' }))), status: 'new', crawled_at: at, created_at: at });
  await c.db('found_leads').insert([
    lead('v1', 'Two Addresses', ['nobox-old@two.example', 'orders@two.example']),
    lead('v2', 'Gone Mailbox', ['nobox@gone.example']),
    lead('v3', 'Takes Anything', ['hi@catchall.example']),
    lead('v4', 'Greylisted', ['hi@greylist.example']),
    lead('v5', 'Dead Domain', ['hi@nomx-dead2.example']),
  ]);
  const made = (await t.api('post', '/lead-autopilot').send({ categories: ['bakeries'], areas: ['LK-11'], source: 'osm', mailbox_id: box.id, subject: 'Hi {business}', body: 'POS' })).body;
  await ap.runLeadAutopilotTick();
  const m = Object.fromEntries((await c.db('found_leads').whereIn('id', ['v1', 'v2', 'v3', 'v4', 'v5'])).map((l) => [l.id, l]));
  assert.equal(m.v1.outreach, 'queued');
  assert.equal(JSON.parse(m.v1.emails)[0].email, 'orders@two.example', 'the verified address first');
  const rec = await c.db('email_campaign_recipients').where({ campaign_id: made.campaign_id });
  assert.deepEqual(rec.map((r) => r.email), ['orders@two.example'], 'only the verified address is queued');
  assert.equal((await c.db('contacts').where({ id: m.v1.contact_id }).first()).email, 'orders@two.example');
  assert.equal(m.v2.outreach, 'skipped_invalid_email');
  assert.equal(m.v5.outreach, 'skipped_invalid_email');
  assert.equal(m.v3.outreach, 'skipped_unverified');
  assert.equal(m.v4.outreach, null, 'no answer yet: asked again later'); assert.ok(m.v4.verify_after > at);
  // No answer three times: given up.
  for (let i = 0; i < 2; i++) {
    await c.db('email_verifications').where({ email: 'hi@greylist.example' }).update({ checked_at: '2020-01-01T00:00:00.000Z' });
    await c.db('found_leads').where({ id: 'v4' }).update({ verify_after: null });
    await ap.runLeadAutopilotTick();
  }
  assert.equal((await c.db('found_leads').where({ id: 'v4' }).first()).outreach, 'skipped_unverified');
  const act = (await t.api('get', `/lead-autopilot/${made.id}/activity`)).body.items;
  assert.equal(act.find((x) => x.id === 'v1').verify.status, 'valid');
  assert.equal(act.find((x) => x.id === 'v2').outreach_label, 'Email does not exist');
  const o = (await t.api('get', `/lead-autopilot/${made.id}`)).body;
  assert.equal(o.stats.skipped.skipped_invalid_email, 2); assert.equal(o.stats.skipped.skipped_unverified, 2);

  // Sending checks again: an address queued earlier that does not exist is not sent.
  await c.db('email_campaign_recipients').insert({ id: 'ver-old', org_id: t.org.id, campaign_id: made.campaign_id, email: 'nobox-q@old.example', name: 'Old', status: 'queued', created_at: at });
  ses.testOutbox.length = 0; ec._clearHolds(); await ec.runEmailCampaignTick();
  const old = await c.db('email_campaign_recipients').where({ id: 'ver-old' }).first();
  assert.equal(old.status, 'failed'); assert.match(old.error, /not verified.*does not exist/);
  assert.ok(ses.testOutbox.some((x) => /orders@two\.example/.test(x.to.address || x.to)));
  assert.ok(!ses.testOutbox.some((x) => /nobox/.test(x.to.address || x.to)));

  // Port 25 blocked: nothing new is queued, and the autopilot says why.
  for (let i = 0; i < 4; i++) await v.checkEmail(`a@noport-x${i}.example`);
  await c.db('found_leads').insert(lead('v6', 'Later Bakery', ['hello@later.example']));
  await ap.runLeadAutopilotTick();
  assert.equal((await c.db('found_leads').where({ id: 'v6' }).first()).outreach, null);
  assert.match((await c.db('lead_autopilots').where({ id: made.id }).first()).last_error, /port 25 is blocked/);
  v._resetVerify();
  await ap.runLeadAutopilotTick();
  assert.equal((await c.db('found_leads').where({ id: 'v6' }).first()).outreach, 'queued', 'once mailboxes can be checked again it carries on');
  assert.doesNotMatch(String((await c.db('lead_autopilots').where({ id: made.id }).first()).last_error || ''), /port 25/);
});
