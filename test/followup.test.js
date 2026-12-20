import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, teardown, newTenant, subscribe, addWebsite } from './helpers.js';

let c; let wa; let fu;
before(async () => { c = await setup(); wa = await import('../src/services/whatsapp.js'); fu = await import('../src/services/followup.js'); });
after(teardown);

const waitFor = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timed out'); };
const SECRET = 'fu-secret';
const delivery = (pid, { from, text }) => ({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp',
  metadata: { phone_number_id: pid }, contacts: [{ wa_id: from, profile: { name: 'Nimal' } }], messages: [{ from, id: `wamid.${crypto.randomUUID()}`, timestamp: '1765000000', type: 'text', text: { body: text } }] } }] }] });
const post = (payload) => { const raw = JSON.stringify(payload);
  return c.request.post('/api/webhooks/whatsapp').set('content-type', 'application/json').set('x-hub-signature-256', `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`).send(raw); };
// The latest noon in Sri Lanka (06:30 UTC) before now, so the night pause does not get in the way; all times count back from it.
const NOON = (() => { const d = new Date(); d.setUTCHours(6, 30, 0, 0); if (d > new Date()) d.setUTCDate(d.getUTCDate() - 1); return d; })();
const noon = () => new Date(NOON);
const ago = (h) => new Date(NOON.getTime() - h * 3600000).toISOString();

test('language: the button the customer tapped, else the script of the details we sent', () => {
  assert.equal(fu.chatLanguage([{ sender_type: 'visitor', body: 'සිංහල' }, { sender_type: 'bot', sender_id: 'auto_reply', body: 'Prices...' }]), 'si');
  assert.equal(fu.chatLanguage([{ sender_type: 'visitor', body: 'தமிழ்' }]), 'ta');
  assert.equal(fu.chatLanguage([{ sender_type: 'visitor', body: 'price?' }, { sender_type: 'agent', attachments: '[]', body: 'POS පැකේජ මිල ගණන් මෙන්න. මාසික ගාස්තුව රු 2,500 යි.' }]), 'si');
  assert.equal(fu.chatLanguage([{ sender_type: 'visitor', body: 'price?' }, { sender_type: 'agent', attachments: '[]', body: 'Our packages start at Rs 2,500 a month.' }]), 'en');
});

test('one follow-up after the details, in the chosen language, only when switched on, inside the 24-hour window, never twice', async () => {
  const t = await newTenant('FollowUp');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '5550009998887', access_token: 'tok', app_secret: SECRET });
  const send = (from, text) => post(delivery('5550009998887', { from, text }));
  const conv = async (from) => waitFor(async () => { const v = await c.db('visitors').where({ phone: `+${from}` }).first(); return v && c.db('conversations').where({ visitor_id: v.id }).first(); });
  const say = (cv, who, body, h, extra = {}) => c.db('messages').insert({ id: crypto.randomUUID(), org_id: t.org.id, conversation_id: cv.id, sender_type: who, sender_name: who === 'agent' ? 'Kasun' : null, body, attachments: '[]', is_internal_note: false, created_at: ago(h), ...extra });
  const quiet = async (cv, h) => c.db('conversations').where({ id: cv.id }).update({ last_message_at: ago(h) });
  const followups = (cv) => c.db('messages').where({ conversation_id: cv.id, sender_id: 'followup' });

  // A Sinhala customer: details 5 hours ago, no answer.
  await send('94770000001', 'සිංහල'); const a = await conv('94770000001');
  await c.db('messages').where({ conversation_id: a.id }).update({ created_at: ago(6) });
  await say(a, 'agent', 'POS පැකේජ මිල ගණන් මෙන්න. මාසික ගාස්තුව රු 2,500 යි. Rs 2,500 per month.', 5); await quiet(a, 5);

  // Off: nothing.
  assert.equal((await fu.sendFollowUps({ at: noon() })).sent, 0);

  const si = 'POS package විස්තර බලන්න පුළුවන් වුණාද? ඔයාගේ business එක මොන වගේ එකක්ද කියලා කිව්වොත්, හරියන package එක මම කියන්නම් 😊';
  const save = await t.api('put', `/websites/${site.id}/widget`).send({ followup_on: true, followup_hours: 4, followup_message: 'Did you get a chance to look at the POS package details? 😊', followup_message_si: si, agent_name: 'POS team' });
  assert.equal(save.status, 200, JSON.stringify(save.body));

  // At night: waits.
  const night = new Date(noon()); night.setUTCHours(18, 0, 0, 0); // 23:30 in Sri Lanka
  assert.equal((await fu.sendFollowUps({ at: night })).sent, 0, 'not at night');

  const out = wa.testOutbox.length;
  const res = await fu.sendFollowUps({ at: noon() });
  const [f] = await followups(a);
  assert.ok(f, `sent ${JSON.stringify(res)}`);
  assert.equal(f.body, si);
  assert.equal(f.sender_name, 'POS team');
  await waitFor(() => wa.testOutbox.slice(out).find((r) => r.body?.text?.body === si && r.body.to === '94770000001'));

  // Never twice for the same customer message.
  await quiet(a, 5);
  await fu.sendFollowUps({ at: noon() });
  assert.equal((await followups(a)).length, 1, 'once');

  // The details only 2 hours ago: not yet. A short "ok thanks" from us is not details. Outside the 24-hour window: nothing.
  await send('94770000002', 'price?'); const b = await conv('94770000002');
  await c.db('messages').where({ conversation_id: b.id }).update({ created_at: ago(3) });
  await say(b, 'agent', 'Our packages start at Rs 2,500 a month.', 2); await quiet(b, 2);
  await send('94770000003', 'hi'); const d = await conv('94770000003');
  await c.db('messages').where({ conversation_id: d.id }).update({ created_at: ago(6) });
  await say(d, 'agent', 'ok thanks', 5); await quiet(d, 5);
  await send('94770000004', 'price?'); const e = await conv('94770000004');
  await c.db('messages').where({ conversation_id: e.id }).update({ created_at: ago(23.5) });
  await say(e, 'agent', 'Our packages start at Rs 2,500 a month.', 18); await quiet(e, 18);
  // The customer answered after the details: nothing.
  await send('94770000005', 'price?'); const g = await conv('94770000005');
  await c.db('messages').where({ conversation_id: g.id }).update({ created_at: ago(8) });
  await say(g, 'agent', 'Our packages start at Rs 2,500 a month.', 7); await say(g, 'visitor', 'ok I will check', 6); await quiet(g, 6);

  await fu.sendFollowUps({ at: noon() });
  for (const [cv, why] of [[b, 'too soon'], [d, 'not details'], [e, 'outside the window'], [g, 'customer answered']]) assert.equal((await followups(cv)).length, 0, why);
});

test('call offer 1 hour after the automatic reply, in the chosen language; the answer goes to Need call with the business, number and time', async () => {
  fu.initCallRequests();
  const t = await newTenant('CallOffer');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'e-sms.lk')).body.website;
  await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '5550007776665', access_token: 'tok', app_secret: SECRET });
  const save = await t.api('put', `/websites/${site.id}/widget`).send({ calloffer_on: true, followup_on: true });
  assert.equal(save.status, 200, JSON.stringify(save.body));
  const send = (from, text) => post(delivery('5550007776665', { from, text }));
  const conv = async (from) => waitFor(async () => { const v = await c.db('visitors').where({ phone: `+${from}` }).first(); return v && c.db('conversations').where({ visitor_id: v.id }).first(); });
  const autoReply = (cv, body, h) => c.db('messages').insert({ id: crypto.randomUUID(), org_id: t.org.id, conversation_id: cv.id, sender_type: 'bot', sender_id: 'auto_reply', sender_name: 'Support team', body, attachments: '[]', is_internal_note: false, created_at: ago(h) });
  const quiet = (cv, h) => c.db('conversations').where({ id: cv.id }).update({ last_message_at: ago(h) });
  const byId = (cv, id) => c.db('messages').where({ conversation_id: cv.id, sender_id: id });

  // The automatic reply only 30 minutes ago: nothing yet, and the follow-up does not jump ahead.
  await send('94771230001', 'සිංහල'); const a = await conv('94771230001');
  await c.db('messages').where({ conversation_id: a.id }).update({ created_at: ago(1) });
  await autoReply(a, 'e-SMS පැකේජ මිල: SMS එකක් රු 0.49 යි.', 0.5); await quiet(a, 0.5);
  await fu.sendFollowUps({ at: noon() });
  assert.equal((await byId(a, 'calloffer')).length, 0, 'not yet');

  // 1.5 hours: the call offer in Sinhala, not the follow-up.
  await c.db('messages').where({ conversation_id: a.id, sender_id: 'auto_reply' }).update({ created_at: ago(1.5) }); await quiet(a, 1.5);
  await c.db('messages').where({ conversation_id: a.id, sender_type: 'visitor' }).update({ created_at: ago(2) });
  await fu.sendFollowUps({ at: noon() });
  const [offer] = await byId(a, 'calloffer');
  assert.equal(offer?.body, 'ඔයාට මේ ගැන මොනවාහරි තව දැනගන්න ඕනනම් call එකක් ගන්නම්, මට free time එකක් කියන්න 😊');
  assert.equal((await byId(a, 'followup')).length, 0);
  await c.db('messages').where({ id: offer.id }).update({ created_at: ago(1) }); // keep the times in order around the fake clock

  // The customer types a time: a call request on Need call; a second message is added to it.
  await send('94771230001', 'හෙට උදේ 10ට');
  await waitFor(() => c.db('tasks').where({ conversation_id: a.id, created_by: 'call_request' }).first());
  await send('94771230001', 'නැත්නම් 11ට');
  await waitFor(async () => (await c.db('tasks').where({ conversation_id: a.id, created_by: 'call_request' }).first())?.title.includes('11'));
  const list = await t.api('get', '/calls');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.calls.length, 1);
  assert.deepEqual([list.body.calls[0].free_time, list.body.calls[0].website, list.body.calls[0].phone, list.body.open], ['හෙට උදේ 10ට · නැත්නම් 11ට', site.name, '+94771230001', 1]);
  const bell = await c.db('notifications').where({ org_id: t.org.id }).where('payload', 'like', '%Call request%').first();
  assert.ok(bell, 'the team gets a 🔔');

  // Not in Follow-ups; ticked as called → nothing open.
  assert.equal((await t.api('get', '/tasks?scope=all')).body.tasks.length, 0);
  await t.api('patch', `/tasks/${list.body.calls[0].id}`).send({ done: true });
  assert.equal((await t.api('get', '/calls')).body.open, 0);

  // The customer answered, so no follow-up later.
  await c.db('messages').where({ conversation_id: a.id }).update({ created_at: ago(6) }); await quiet(a, 6);
  await fu.sendFollowUps({ at: noon() });
  assert.equal((await byId(a, 'followup')).length, 0);
});

test('POS flow: language → welcome + questions as two messages at once → 10 minutes without an answer → the website link / call time message', async () => {
  const t = await newTenant('PosFlow');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '5550004443332', access_token: 'tok', app_secret: SECRET });
  const save = await t.api('put', `/websites/${site.id}/widget`).send({ auto_reply_on: true, wa_language_buttons: true, auto_reply_message: 'Hi {name}!\n---\nTell us your business',
    auto_reply_message_si: '👋 ආයුබෝවන් {name},\nPOSSystem.lk වෙත සාදරයෙන් පිළිගන්නවා! 🙏\n---\n📝 පොඩි විස්තර ටිකක් ඕනේ', calloffer_on: true, calloffer_minutes: 10,
    calloffer_message_si: '🌐 විස්තර https://possystem.lk' });
  assert.equal(save.status, 200, JSON.stringify(save.body));
  const out = wa.testOutbox.length;
  await post(delivery('5550004443332', { from: '94779990001', text: 'hi' }));
  await waitFor(() => c.db('messages').where({ sender_type: 'bot' }).where('body', 'like', 'Please choose your language%').first());
  await post(delivery('5550004443332', { from: '94779990001', text: 'සිංහල' }));
  const parts = await waitFor(async () => { const r = await c.db('messages').where({ org_id: t.org.id, sender_id: 'auto_reply' }).whereNot('body', 'like', 'Please choose%').orderBy('created_at'); return r.length === 2 && r; });
  assert.equal(parts[0].body, '👋 ආයුබෝවන් Nimal,\nPOSSystem.lk වෙත සාදරයෙන් පිළිගන්නවා! 🙏');
  assert.equal(parts[1].body, '📝 පොඩි විස්තර ටිකක් ඕනේ');
  await waitFor(() => { const s = wa.testOutbox.slice(out).map((r) => r.body?.text?.body).filter(Boolean); return s.indexOf(parts[0].body) >= 0 && s.indexOf(parts[1].body) > s.indexOf(parts[0].body); });

  const cv = await c.db('conversations').where({ id: parts[0].conversation_id }).first();
  const later = (min) => new Date(Date.now() + min * 60000);
  await fu.sendFollowUps({ at: later(5) });
  assert.equal((await c.db('messages').where({ conversation_id: cv.id, sender_id: 'calloffer' })).length, 0, 'not after 5 minutes');
  await fu.sendFollowUps({ at: later(11) });
  const [third] = await c.db('messages').where({ conversation_id: cv.id, sender_id: 'calloffer' });
  assert.equal(third?.body, '🌐 විස්තර https://possystem.lk');
});

test('WhatsApp form: details form button on message 2; after it is submitted, the link and the call-time form; answers in the chat and on Need call', async () => {
  const t = await newTenant('PosForm');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  const num = (await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '5550002221110', waba_id: '1234500099', access_token: 'tok', app_secret: SECRET })).body;
  assert.ok(num.id, JSON.stringify(num));
  const save = await t.api('put', `/websites/${site.id}/widget`).send({ auto_reply_on: true, wa_language_buttons: true, wa_form_on: true,
    auto_reply_message_si: '👋 ආයුබෝවන් {name},\n---\n📝 පොඩි විස්තර ටිකක් ඕනේ', form_after_message_si: '🌐 https://possystem.lk', form_call_message_si: '📞 call time එකක් පහළින් දෙන්න 👇' });
  assert.equal(save.status, 200, JSON.stringify(save.body));
  const from = '94778880001';
  const out = wa.testOutbox.length;
  await post(delivery('5550002221110', { from, text: 'hi' }));
  await waitFor(() => c.db('messages').where({ org_id: t.org.id, sender_type: 'bot' }).where('body', 'like', 'Please choose your language%').first());
  await post(delivery('5550002221110', { from, text: 'සිංහල' }));
  const sent = () => wa.testOutbox.slice(out);
  const flowMsg = await waitFor(() => sent().find((r) => r.body?.interactive?.type === 'flow'));
  const made = sent().filter((r) => r.path === '/1234500099/flows');
  assert.equal(made.length, 1);
  assert.match(made[0].body.flow_json, /business_name/);
  assert.doesNotMatch(made[0].body.flow_json, /demo_time/, 'no demo time field');
  assert.equal(made[0].body.publish, true);
  assert.equal(flowMsg.body.interactive.body.text, '📝 පොඩි විස්තර ටිකක් ඕනේ');
  assert.equal(flowMsg.body.interactive.action.parameters.flow_cta, 'විස්තර දෙන්න');
  const texts = sent().map((r) => r.body?.text?.body || (r.body?.interactive?.type === 'flow' ? 'FORM' : null)).filter(Boolean);
  assert.ok(texts.indexOf('👋 ආයුබෝවන් Nimal,') >= 0 && texts.indexOf('👋 ආයුබෝවන් Nimal,') < texts.indexOf('FORM'), `in order: ${texts}`);
  const token = flowMsg.body.interactive.action.parameters.flow_token;
  const convId = token.split(':')[2];

  const submit = (data) => { const p = delivery('5550002221110', { from, text: 'x' }); const m = p.entry[0].changes[0].value.messages[0];
    delete m.text; m.type = 'interactive'; m.interactive = { type: 'nfm_reply', nfm_reply: { name: 'flow', body: 'Sent', response_json: JSON.stringify(data) } }; return post(p); };
  await submit({ flow_token: token, business_name: 'Nimal Stores', business_type: 'supermarket' });
  const answer = await waitFor(() => c.db('messages').where({ conversation_id: convId, sender_type: 'visitor' }).where('body', 'like', '📝 Business name%').first());
  assert.equal(answer.body, '📝 Business name: Nimal Stores\nBusiness type: Supermarket');
  const callForm = await waitFor(() => sent().find((r) => r.body?.interactive?.type === 'flow' && r.body.interactive.action.parameters.flow_token.startsWith('call:')));
  assert.equal(callForm.body.interactive.body.text, '📞 call time එකක් පහළින් දෙන්න 👇');
  const t2 = sent().map((r) => r.body?.text?.body || (r.body?.interactive?.action?.parameters?.flow_token?.startsWith('call:') ? 'CALLFORM' : null)).filter(Boolean);
  assert.ok(t2.indexOf('🌐 https://possystem.lk') >= 0 && t2.indexOf('🌐 https://possystem.lk') < t2.indexOf('CALLFORM'), `link before the call form: ${t2}`);
  assert.equal(await c.db('tasks').where({ conversation_id: convId, created_by: 'call_request' }).first(), undefined, 'no time given yet');
  const contact = await c.db('contacts').where({ id: (await c.db('conversations').where({ id: convId }).first()).contact_id }).first();
  assert.equal(JSON.parse(contact.attributes).business_name, 'Nimal Stores');

  await submit({ flow_token: callForm.body.interactive.action.parameters.flow_token, call_time: 'අද හවස 4ට' });
  const req = await waitFor(() => c.db('tasks').where({ conversation_id: convId, created_by: 'call_request' }).first());
  assert.equal(req.title, 'අද හවස 4ට');
  assert.equal(sent().filter((r) => r.path === '/1234500099/flows').length, 2, 'each form is made once');

  // A second customer: the forms already exist at Meta.
  await post(delivery('5550002221110', { from: '94778880002', text: 'hi' }));
  await new Promise((r) => setTimeout(r, 100));
  await post(delivery('5550002221110', { from: '94778880002', text: 'සිංහල' }));
  await waitFor(() => sent().filter((r) => r.body?.interactive?.type === 'flow' && r.body.to === '94778880002').length === 1);
  assert.equal(sent().filter((r) => r.path === '/1234500099/flows').length, 2);
});

test('follow-up chain with the form on: 4 h after the form messages, then 2 h later two messages, then 1 h later one more; nothing for a customer who did not fill the form', async () => {
  const t = await newTenant('Chain');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'possystem.lk')).body.website;
  await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '5550001110009', access_token: 'tok', app_secret: SECRET });
  const save = await t.api('put', `/websites/${site.id}/widget`).send({ wa_form_on: true, followup_on: true, followup_hours: 4, followup_message_si: 'F1',
    followup2_minutes: 120, followup2_message_si: 'F2a\n---\nF2b', followup3_minutes: 60, followup3_message_si: 'F3', followup4_minutes: 60, followup4_message_si: 'F4', followup_calls: true });
  assert.equal(save.status, 200, JSON.stringify(save.body));
  const conv = async (from) => waitFor(async () => { const v = await c.db('visitors').where({ phone: `+${from}` }).first(); return v && c.db('conversations').where({ visitor_id: v.id }).first(); });
  const say = (cv, who, id, body, h) => c.db('messages').insert({ id: crypto.randomUUID(), org_id: t.org.id, conversation_id: cv.id, sender_type: who, sender_id: id, body, attachments: '[]', is_internal_note: false, created_at: ago(h) });
  const quiet = (cv, h) => c.db('conversations').where({ id: cv.id }).update({ last_message_at: ago(h) });
  const FU = ['followup', 'followup2', 'followup3', 'followup4'];
  const ours = async (cv) => (await c.db('messages').where({ conversation_id: cv.id, sender_type: 'bot' }).whereIn('sender_id', FU).orderBy('created_at')).map((m) => m.body);
  const age = async (cv, h) => { await c.db('messages').where({ conversation_id: cv.id }).whereIn('sender_id', FU).where('created_at', '>', ago(0.01)).update({ created_at: ago(h) }); await quiet(cv, h); };

  await post(delivery('5550001110009', { from: '94776660001', text: 'සිංහල' })); const a = await conv('94776660001');
  await c.db('messages').where({ conversation_id: a.id }).update({ created_at: ago(8) });
  await say(a, 'bot', 'auto_reply', 'details form', 7.9);
  await say(a, 'visitor', null, '📝 Business name: Nimal Stores', 7.5);
  await say(a, 'bot', 'wa_form', '🌐 https://possystem.lk', 7.4); await say(a, 'bot', 'wa_form', '📞 call time', 7.4); await quiet(a, 7.4);
  // Filled in the language only, never the form: nothing.
  await post(delivery('5550001110009', { from: '94776660002', text: 'සිංහල' })); const b = await conv('94776660002');
  await c.db('messages').where({ conversation_id: b.id }).update({ created_at: ago(8) });
  await say(b, 'bot', 'auto_reply', 'details form', 7.9); await quiet(b, 7.9);

  await fu.sendFollowUps({ at: noon() });
  assert.deepEqual(await ours(a), ['F1']); assert.deepEqual(await ours(b), []);
  await fu.sendFollowUps({ at: noon() });
  assert.deepEqual(await ours(a), ['F1'], 'step 2 waits 2 hours');
  await age(a, 3.5);
  await fu.sendFollowUps({ at: noon() });
  assert.deepEqual(await ours(a), ['F1', 'F2a', 'F2b']);
  await fu.sendFollowUps({ at: noon() });
  assert.equal((await ours(a)).length, 3, 'step 3 waits 1 hour');
  await age(a, 1.5);
  await fu.sendFollowUps({ at: noon() });
  assert.deepEqual(await ours(a), ['F1', 'F2a', 'F2b', 'F3']);
  await age(a, 1.1);
  await fu.sendFollowUps({ at: noon() });
  assert.deepEqual(await ours(a), ['F1', 'F2a', 'F2b', 'F3', 'F4']);
  await age(a, 1.1);
  await fu.sendFollowUps({ at: noon() });
  assert.equal((await ours(a)).length, 5, 'the end');

  // An answer to a follow-up goes to Need call.
  fu.initCallRequests();
  await c.db('messages').where({ conversation_id: a.id, sender_id: 'followup4' }).update({ created_at: new Date(Date.now() - 60000).toISOString() }); // within the last day, whatever the time of the test
  await post(delivery('5550001110009', { from: '94776660001', text: 'හෙට 3ට meeting එකක් ගමු' }));
  const req = await waitFor(() => c.db('tasks').where({ conversation_id: a.id, created_by: 'call_request' }).first());
  assert.equal(req.title, 'හෙට 3ට meeting එකක් ගමු');
});

test('e-SMS flow: 4 messages at once, the last with a call-time box; follow-ups 2 h, 4 h (with a call-time box) and 8 h later, with the name', async () => {
  fu.initCallRequests();
  const t = await newTenant('EsmsFlow');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'e-sms.lk')).body.website;
  await t.api('post', '/whatsapp').send({ website_id: site.id, phone_number_id: '5550006665554', waba_id: '9876500011', access_token: 'tok', app_secret: SECRET });
  const save = await t.api('put', `/websites/${site.id}/widget`).send({ auto_reply_on: true, wa_language_buttons: true, wa_form_on: true, wa_form_kind: 'call',
    auto_reply_message_si: 'ආයුබෝවන් {name} 👋\n---\n✅ Sender ID\n---\n📦 packages\n---\n👉 register + free time එකක් type කරන්න',
    followup_on: true, followup_hours: 2, followup_message_si: 'E1', followup2_minutes: 240, followup2_message_si: 'E2', followup2_call_form: true,
    followup3_minutes: 480, followup3_message_si: 'Hello {name}, E3', followup_calls: true });
  assert.equal(save.status, 200, JSON.stringify(save.body));
  const start = new Date(); start.setUTCHours(1, 0, 0, 0); if (start < new Date()) start.setUTCDate(start.getUTCDate() + 1); // 06:30 in Sri Lanka
  c.clock.reset(); c.clock.advance(start.getTime() - Date.now());
  try {
  const from = '94775550001'; const out = wa.testOutbox.length; const sent = () => wa.testOutbox.slice(out);
  await post(delivery('5550006665554', { from, text: 'hi' }));
  await waitFor(() => c.db('messages').where({ org_id: t.org.id, sender_type: 'bot' }).where('body', 'like', 'Please choose your language%').first());
  await post(delivery('5550006665554', { from, text: 'සිංහල' }));
  const form = await waitFor(() => sent().find((r) => r.body?.interactive?.type === 'flow'));
  assert.equal(form.body.interactive.body.text, '👉 register + free time එකක් type කරන්න');
  assert.ok(form.body.interactive.action.parameters.flow_token.startsWith('call:si:'));
  assert.deepEqual(sent().map((r) => r.body?.text?.body).filter(Boolean), ['ආයුබෝවන් Nimal 👋', '✅ Sender ID', '📦 packages'], 'the first three, in order');
  const cv = await c.db('conversations').where({ id: form.body.interactive.action.parameters.flow_token.split(':')[2] }).first();

  // Follow-ups, on the app clock (the chat started at 06:30 in Sri Lanka, so every step falls in the day).
  const FU = ['followup', 'followup2', 'followup3'];
  const ours = async () => (await c.db('messages').where({ conversation_id: cv.id }).whereIn('sender_id', FU).orderBy('created_at')).map((m) => m.body);
  const hours = async (h) => { c.clock.advance(h * 3600000); await fu.sendFollowUps(); };
  await hours(1.9);
  assert.deepEqual(await ours(), [], 'not before 2 hours');
  await hours(0.2);
  assert.deepEqual(await ours(), ['E1']);
  await hours(4.1);
  assert.equal((await ours())[1], 'E2\n\n[📝 Time එක දෙන්න]', 'step 2 with the call-time box');
  assert.ok(sent().some((r) => r.body?.interactive?.type === 'flow' && r.body.interactive.body.text === 'E2'));
  await hours(8.1);
  assert.equal((await ours())[2], 'Hello Nimal, E3');

  // The customer gives a time in the box: Need call, once.
  const p = delivery('5550006665554', { from, text: 'x' }); const m = p.entry[0].changes[0].value.messages[0];
  delete m.text; m.type = 'interactive'; m.interactive = { type: 'nfm_reply', nfm_reply: { name: 'flow', body: 'Sent', response_json: JSON.stringify({ flow_token: `call:si:${cv.id}`, call_time: 'අද 5ට' }) } };
  await post(p);
  const req = await waitFor(() => c.db('tasks').where({ conversation_id: cv.id, created_by: 'call_request' }).first());
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await c.db('tasks').where({ id: req.id }).first()).title, 'අද 5ට');
  } finally { c.clock.reset(); }
});
