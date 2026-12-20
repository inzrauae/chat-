import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { teardown, setup, newTenant, addWebsite } from './helpers.js';

before(async () => { await setup(); });
after(teardown);

test('morning report in Telegram: yesterday (Sri Lanka time) visits, sources, chats, leads, quotations and sales; once a day, after 8:00, can be turned off', async () => {
  const t = await newTenant('Report');
  const { db } = await import('../src/db/index.js');
  const { alertOutbox } = await import('../src/services/telegram.js');
  const { sendDueReports } = await import('../src/services/dailyreport.js');
  const site = (await addWebsite(t, 'possystem.lk', 'https://possystem.lk')).body.website;
  const org = t.org.id; const Y = '2026-12-19T05:00:00.000Z'; const before2 = '2026-12-18T05:00:00.000Z';
  await db('integrations').where({ type: 'telegram' }).update({ is_active: false }); // other tests' groups stay quiet
  await db('integrations').insert({ id: 'rep-tg', org_id: org, type: 'telegram', is_active: true, website_id: null, config: JSON.stringify({ bot_token: '1:x', chat_id: '-100777' }), created_at: Y });
  await db('visitors').insert([1, 2, 3].map((i) => ({ id: `rv${i}`, org_id: org, website_id: site.id, token_hash: `rep-${i}`, created_at: Y })));
  const visit = (id, v, source, at, extra = {}) => ({ id, org_id: org, website_id: site.id, visitor_id: v, source, created_at: at, ...extra });
  await db('visits').insert([
    visit('r1', 'rv1', 'organic', Y), visit('r2', 'rv1', 'organic', Y), visit('r3', 'rv2', 'google_ads', Y, { utm_term: 'POS System' }), visit('r4', 'rv3', 'ai', Y, { source_detail: 'ChatGPT' }),
    visit('r5', 'rv3', 'bot', Y), visit('r6', 'rv1', 'organic', before2), visit('r7', 'rv2', 'organic', before2),
    visit('r8', 'rv1', 'organic', '2026-12-19T19:00:00.000Z'), // after midnight in Sri Lanka: today, not yesterday
  ]);
  await db('conversations').insert([{ id: 'rc1', org_id: org, website_id: site.id, status: 'open', channel: 'whatsapp', created_at: Y }, { id: 'rc2', org_id: org, website_id: site.id, status: 'open', channel: 'widget', created_at: Y }]);
  await db('contacts').insert([
    { id: 'rl1', org_id: org, website_id: site.id, name: 'A', stage: 'interested', tags: '[]', attributes: '{}', created_at: Y },
    { id: 'rl2', org_id: org, website_id: site.id, name: 'B', stage: 'won', won_at: Y, deal_value: 85000, tags: '[]', attributes: '{}', created_at: before2 },
  ]);
  await db('erp_documents').insert({ id: 'rq1', org_id: org, send_id: 'rep-send-1', conversation_id: 'rc1', user_id: t.user.id, kind: 'quotation', number: 'Q1', amount: 150000, paid: 0, created_at: Y });

  alertOutbox.length = 0;
  assert.equal(await sendDueReports(Date.parse('2026-12-20T01:00:00Z')), 0, '6:30 in Sri Lanka: too early');
  assert.equal(await sendDueReports(Date.parse('2026-12-20T03:30:00Z')), 1);
  const text = alertOutbox[0].text;
  assert.equal(alertOutbox[0].chat_id, '-100777');
  assert.match(text, /Yesterday on all websites<\/b> \(Sat 19 Dec\)/);
  assert.match(text, /Visits: <b>4<\/b> \(▲100% vs the day before\) · 3 people/);
  assert.match(text, /From: Google search 2 · Google Ads 1 · AI assistants 1/);
  assert.match(text, /AI: ChatGPT 1/);
  assert.match(text, /Ad keywords: "pos system" 1/);
  assert.match(text, /Chats: <b>2<\/b> \(WhatsApp 1, website 1\)|Chats: <b>2<\/b> \(website 1, WhatsApp 1\)/);
  assert.match(text, /New leads: <b>1<\/b>/);
  assert.match(text, /Quotations: 1 · Rs 150,000/);
  assert.match(text, /Won: <b>1<\/b> · Rs 85,000/);
  assert.equal(await sendDueReports(Date.parse('2026-12-20T05:30:00Z')), 0, 'once a day');

  // A group can turn it off.
  assert.equal((await t.api('get', '/telegram')).body.items.find((i) => i.id === 'rep-tg').daily_report, true);
  assert.equal((await t.api('patch', '/telegram/rep-tg').send({ daily_report: false })).status, 200);
  assert.equal((await t.api('get', '/telegram')).body.items.find((i) => i.id === 'rep-tg').daily_report, false);
  assert.equal(await sendDueReports(Date.parse('2026-12-21T03:30:00Z')), 0);
});
