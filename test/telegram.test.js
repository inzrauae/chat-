import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { teardown, setup, newTenant, addWebsite } from './helpers.js';

// Fake Telegram Bot API: records every call and answers like Telegram does.
const calls = [];
let nextId = 1000;
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const [, token, method] = req.url.match(/^\/bot([^/]+)\/(\w+)/) || [];
    const payload = body ? JSON.parse(body) : {};
    calls.push({ token, method, payload });
    let result = true;
    if (method === 'getMe') {
      if (token.startsWith('999')) { res.writeHead(401); return res.end(JSON.stringify({ ok: false, description: 'Unauthorized' })); }
      result = { id: Number(token.split(':')[0]), is_bot: true, username: `bot${token.split(':')[0]}` };
    }
    if (method === 'sendMessage') result = { message_id: nextId++, chat: { id: payload.chat_id }, text: payload.text };
    if (method === 'getUpdates') result = [];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result }));
  });
});

let c; let telegram;
before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  process.env.TELEGRAM_API_BASE = `http://127.0.0.1:${fake.address().port}`;
  c = await setup();
  telegram = await import('../src/services/telegram.js');
});
after(async () => { await new Promise((r) => fake.close(r)); await teardown(); });

const TOKEN_A = '111111:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const TOKEN_B = '222222:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const settle = async () => { await new Promise((r) => setTimeout(r, 50)); await telegram.telegramIdle(); }; // forwarding runs asynchronously after the message is stored
const sentTo = (token) => calls.filter((x) => x.token === token && x.method === 'sendMessage');

test('telegram: connect, forward visitor messages, reply back to the visitor', async () => {
  const t = await newTenant('Tg');
  const site = (await addWebsite(t, 'Shop', 'https://shop.example')).body.website;

  // Bad token is rejected; good token connects and returns the /connect command.
  assert.equal((await t.api('post', '/telegram').send({ bot_token: '999999:XXXXXXXXXXXXXXXXXXXXXXXXXXXXXX' })).status, 400);
  const con = await t.api('post', '/telegram').send({ bot_token: TOKEN_A });
  assert.equal(con.status, 201, JSON.stringify(con.body));
  assert.match(con.body.connect_command, /^\/connect@bot111111 [A-Z0-9]{8}$/);
  const integ = await c.db('integrations').where({ id: con.body.id }).first();

  // The token is never returned by the generic integrations list.
  const list = await t.api('get', '/integrations');
  assert.ok(!JSON.stringify(list.body).includes(TOKEN_A));
  const status = (await t.api('get', '/telegram')).body.items[0];
  assert.equal(status.connected, false);
  assert.ok(!JSON.stringify(status).includes(TOKEN_A));

  // A stranger with the wrong code cannot link their chat.
  await telegram.handleUpdate(integ, { update_id: 1, message: { message_id: 1, chat: { id: -5555, type: 'group', title: 'Strangers' }, text: '/connect@bot111111 WRONG123' } });
  assert.equal((await t.api('get', '/telegram')).body.items[0].connected, false);
  // The team group links with the right code.
  const code = con.body.connect_command.split(' ')[1];
  await telegram.handleUpdate(await c.db('integrations').where({ id: integ.id }).first(), { update_id: 2, message: { message_id: 2, chat: { id: -1001, type: 'supergroup', title: 'Support team' }, text: `/connect@bot111111 ${code}` } });
  const linked = (await t.api('get', '/telegram')).body.items[0];
  assert.equal(linked.connected, true);
  assert.equal(linked.chat_title, 'Support team');

  // A visitor writes on the website → message arrives in the Telegram group.
  const sess = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({ url: 'https://shop.example/pricing' });
  const token = sess.body.visitor_token;
  const m = await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', token).send({ body: 'Do you ship to Kandy?', email: 'nimal@example.test' });
  assert.equal(m.status, 201);
  await settle();
  const fwd = sentTo(TOKEN_A).filter((x) => String(x.payload.chat_id) === '-1001');
  const first = fwd.find((x) => x.payload.text.includes('Do you ship to Kandy?'));
  assert.ok(first, 'visitor message forwarded');
  assert.match(first.payload.text, /NEW CHAT/); assert.match(first.payload.text, /<b>Website:<\/b> Shop/); assert.match(first.payload.text, /Conversation #1/);
  assert.match(first.payload.text, /shop\.example\/pricing/);
  const link = await c.db('telegram_links').where({ conversation_id: m.body.conversation_id }).first();
  assert.ok(link);

  // The team replies to the forwarded message in Telegram → visitor receives it.
  const fresh = await c.db('integrations').where({ id: integ.id }).first();
  await telegram.handleUpdate(fresh, { update_id: 3, message: { message_id: 50, from: { first_name: 'Kasun' }, chat: { id: -1001, type: 'supergroup' }, text: 'Yes, delivery in 2 days 🚚', reply_to_message: { message_id: link.tg_message_id } } });
  const hist = await c.request.get(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', token);
  assert.ok(hist.body.messages.some((x) => x.sender_type === 'agent' && x.body === 'Yes, delivery in 2 days 🚚'), JSON.stringify(hist.body.messages));
  // It also shows in the dashboard inbox.
  const conv = await t.api('get', `/conversations/${m.body.conversation_id}`);
  assert.ok(conv.body.messages.some((x) => x.body === 'Yes, delivery in 2 days 🚚'));

  assert.ok(!first.payload.text.includes('/app#/inbox'), 'no dashboard link needed');

  // Just typing in the chat (no Reply) answers the most recent visitor.
  await telegram.handleUpdate(fresh, { update_id: 40, message: { message_id: 60, chat: { id: -1001, type: 'supergroup' }, text: 'Anything else I can help with?' } });
  const hist2 = await c.request.get(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', token);
  assert.ok(hist2.body.messages.some((x) => x.sender_type === 'agent' && x.body === 'Anything else I can help with?'));

  // A reply typed in the dashboard is shown in Telegram too; Telegram's own replies are not echoed back.
  calls.length = 0;
  assert.equal((await t.api('post', `/conversations/${m.body.conversation_id}/messages`).send({ body: 'Sent from the dashboard' })).status, 201);
  await settle();
  assert.ok(sentTo(TOKEN_A).some((x) => x.payload.text.includes('Sent from the dashboard')));
  assert.ok(!sentTo(TOKEN_A).some((x) => x.payload.text.includes('Anything else I can help with?')));

  // "//" notes stay inside the team.
  const before = (await c.db('messages').where({ conversation_id: m.body.conversation_id })).length;
  await telegram.handleUpdate(fresh, { update_id: 4, message: { message_id: 51, chat: { id: -1001, type: 'supergroup' }, text: '// who is on lunch?' } });
  // Replies from another (unlinked) chat are ignored.
  await telegram.handleUpdate(fresh, { update_id: 5, message: { message_id: 52, chat: { id: -5555, type: 'group' }, text: 'spam', reply_to_message: { message_id: link.tg_message_id } } });
  assert.equal((await c.db('messages').where({ conversation_id: m.body.conversation_id })).length, before);

  // /close as a reply closes the chat.
  await telegram.handleUpdate(fresh, { update_id: 6, message: { message_id: 53, chat: { id: -1001, type: 'supergroup' }, text: '/close', reply_to_message: { message_id: link.tg_message_id } } });
  assert.equal((await c.db('conversations').where({ id: m.body.conversation_id }).first()).status, 'closed');

  // Test button and disconnect.
  assert.equal((await t.api('post', `/telegram/${integ.id}/test`)).status, 200);
  assert.equal((await t.api('delete', `/telegram/${integ.id}`)).status, 200);
  assert.equal((await t.api('get', '/telegram')).body.items.length, 0);
});

test('telegram: tenants are isolated and webhooks need the secret', async () => {
  const a = await newTenant('TgA');
  const b = await newTenant('TgB');
  const siteA = (await addWebsite(a, 'A site')).body.website;
  const siteB = (await addWebsite(b, 'B site')).body.website;
  const ca = await a.api('post', '/telegram').send({ bot_token: TOKEN_A });
  const cb = await b.api('post', '/telegram').send({ bot_token: TOKEN_B });
  assert.equal(ca.status, 201); assert.equal(cb.status, 201);
  // The same bot cannot be connected to a second workspace.
  assert.equal((await b.api('post', '/telegram').send({ bot_token: TOKEN_A })).status, 400);
  // B cannot manage A's integration.
  assert.equal((await b.api('delete', `/telegram/${ca.body.id}`)).status, 404);
  assert.equal((await b.as('get', `/api/orgs/${a.org.id}/telegram`)).status, 404);

  for (const [t, id, chat] of [[a, ca.body.id, -100], [b, cb.body.id, -200]]) {
    const row = await c.db('integrations').where({ id }).first();
    await telegram.handleUpdate(row, { update_id: 1, message: { message_id: 1, chat: { id: chat, type: 'group', title: 'g' }, text: `/connect ${(await t.api('get', '/telegram')).body.items[0].connect_command.split(' ')[1]}` } });
  }
  calls.length = 0;
  const sess = await c.request.post(`/widget/v1/${siteA.widget_key}/session`).send({});
  await c.request.post(`/widget/v1/${siteA.widget_key}/messages`).set('x-visitor-token', sess.body.visitor_token).send({ body: 'secret question for A' });
  await settle();
  assert.equal(sentTo(TOKEN_A).filter((x) => x.payload.text.includes('secret question for A')).length, 1);
  assert.equal(sentTo(TOKEN_B).length, 0, "B's bot never sees A's visitors");

  // A reply in B's group that points at A's forwarded message id cannot reach A's visitor.
  const linkA = await c.db('telegram_links').where({ integration_id: ca.body.id }).first();
  const rowB = await c.db('integrations').where({ id: cb.body.id }).first();
  const countBefore = (await c.db('messages').where({ conversation_id: linkA.conversation_id })).length;
  await telegram.handleUpdate(rowB, { update_id: 9, message: { message_id: 9, chat: { id: -200, type: 'group' }, text: 'hijack', reply_to_message: { message_id: linkA.tg_message_id } } });
  assert.equal((await c.db('messages').where({ conversation_id: linkA.conversation_id })).length, countBefore);
  void siteB;

  // Webhook endpoint rejects a missing/wrong secret.
  const bad = await c.request.post(`/api/webhooks/telegram/${ca.body.id}`).set('x-telegram-bot-api-secret-token', 'wrong').send({ update_id: 1 });
  assert.equal(bad.status, 403);
  const cfg = JSON.parse((await c.db('integrations').where({ id: ca.body.id }).first()).config);
  const good = await c.request.post(`/api/webhooks/telegram/${ca.body.id}`).set('x-telegram-bot-api-secret-token', cfg.webhook_secret).send({ update_id: 2, message: { message_id: 2, chat: { id: -100, type: 'group' }, text: '/help' } });
  assert.equal(good.status, 200);
});

test('telegram: members take and assign chats', async () => {
  const t = await newTenant('TgAssign');
  const site = (await addWebsite(t, 'Store')).body.website;
  const TOKEN = '333333:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
  const con = await t.api('post', '/telegram').send({ bot_token: TOKEN });
  const code = con.body.connect_command.split(' ')[1];
  const integ = () => c.db('integrations').where({ id: con.body.id }).first();
  const G = -300;
  let mid = 500;
  const send = async (from, text, replyTo) => telegram.handleUpdate(await integ(), { update_id: mid, message: { message_id: mid++, from, chat: { id: G, type: 'supergroup' }, text, ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}) } });
  const kasun = { id: 1, first_name: 'Kasun', username: 'kasun' };
  const amali = { id: 2, first_name: 'Amali', username: 'amali' };
  const nuwan = { id: 3, first_name: 'Nuwan' };
  await send(kasun, `/connect ${code}`);

  const visitor = async (name, body) => {
    const s = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({ name });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const m = await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', s.body.visitor_token).send({ body });
    await settle();
    const link = await c.db('telegram_links').where({ conversation_id: m.body.conversation_id }).orderBy('created_at', 'desc').first();
    return { token: s.body.visitor_token, conv: m.body.conversation_id, tgMsg: link.tg_message_id };
  };
  const agentMsgs = async (conv) => (await c.db('messages').where({ conversation_id: conv, sender_type: 'agent' })).map((x) => x.body);
  const lastBotText = () => sentTo(TOKEN).at(-1).payload.text;

  const v1 = await visitor('Saman', 'Price of item A?');
  const v2 = await visitor('Dilini', 'Is the shop open today?');

  // Kasun takes Saman's chat by replying /take to it.
  await send(kasun, '/take', v1.tgMsg);
  assert.match(lastBotText(), /Kasun is now handling Saman/);
  // Kasun types without Reply → goes to HIS chat (Saman), not the latest one (Dilini).
  await send(kasun, 'Item A is Rs. 2500');
  assert.deepEqual(await agentMsgs(v1.conv), ['Item A is Rs. 2500']);
  assert.deepEqual(await agentMsgs(v2.conv), []);

  // Dilini's chat (number from /chats) is assigned to Amali by @username.
  await send(kasun, '/chats');
  assert.match(lastBotText(), /#1 Saman/);
  assert.match(lastBotText(), /#2 Dilini/);
  const n = '2'; // chat numbers are stable: Dilini's chat stays #2 even after new messages
  await send(kasun, `/assign ${n} @amali`);
  assert.match(lastBotText(), /Dilini is assigned to @amali/);

  // New messages from Dilini mention @amali so she is notified.
  const s2 = await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', v2.token).send({ body: 'Hello?' });
  assert.equal(s2.status, 201);
  await settle();
  assert.match(sentTo(TOKEN).filter((x) => x.payload.text.includes('Hello?')).at(-1).payload.text, /👤 @amali/);

  // Nuwan (not assigned) types: the latest chat belongs to Amali → blocked, not sent.
  await send(nuwan, 'I can help!');
  assert.match(lastBotText(), /handled by @amali — your message was NOT sent/);
  assert.deepEqual(await agentMsgs(v2.conv), []);
  // Amali types → reaches Dilini.
  await send(amali, 'Yes, open until 8pm');
  assert.deepEqual(await agentMsgs(v2.conv), ['Yes, open until 8pm']);
  // Explicit Reply always works, even for someone else's chat.
  await send(nuwan, 'Also on Sunday 9-5', v2.tgMsg);
  assert.deepEqual(await agentMsgs(v2.conv), ['Yes, open until 8pm', 'Also on Sunday 9-5']);

  // Release, then /close by number.
  await send(amali, '/release', v2.tgMsg);
  assert.equal((await c.db('telegram_assignments').where({ conversation_id: v2.conv })).length, 0);
  await send(kasun, `/close ${n}`);
  assert.equal((await c.db('conversations').where({ id: v2.conv }).first()).status, 'closed');
});

test('telegram: card with inline buttons — take, assign, reply, note, pending, resolve, history', async () => {
  const t = await newTenant('TgCards');
  const site = (await addWebsite(t, 'POSSystem.lk', 'https://possystem.lk')).body.website;
  const TOKEN = '444444:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';
  const con = await t.api('post', '/telegram').send({ bot_token: TOKEN });
  const integ = () => c.db('integrations').where({ id: con.body.id }).first();
  const G = -400;
  let upd = 9000; let mid = 700;
  const john = { id: 11, first_name: 'Kasun', username: 'kasun' };
  const amali = { id: 12, first_name: 'Amali', username: 'amali' };
  const say = async (from, text, replyTo) => telegram.processUpdate(await integ(), { update_id: upd++, message: { message_id: mid++, from, chat: { id: G, type: 'supergroup' }, text, ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}) } });
  const press = async (from, data, cardId) => telegram.processUpdate(await integ(), { update_id: upd++, callback_query: { id: `cq${upd}`, from, data, message: { message_id: cardId, chat: { id: G, type: 'supergroup' } } } });
  const lastCall = (method) => calls.filter((x) => x.token === TOKEN && x.method === method).at(-1);

  await say(john, `/connect ${con.body.connect_command.split(' ')[1]}`);
  await say(amali, 'hi team'); // Amali becomes a known member

  const s = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({ name: 'John', email: 'john@example.com' });
  const m = await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', s.body.visitor_token).send({ body: 'I need more information about your cloud POS system.' });
  await settle();
  const card = sentTo(TOKEN).find((x) => x.payload.text.includes('cloud POS'));
  assert.equal(card.payload.parse_mode, 'HTML');
  for (const re of [/<b>Website:<\/b> POSSystem\.lk/, /<b>Customer:<\/b> John/, /<b>Email:<\/b> john@example\.com/, /<b>Message:<\/b> I need more information/, /Conversation #1/, /🟢 New · 🔵 Unassigned/]) assert.match(card.payload.text, re);
  const buttons = card.payload.reply_markup.inline_keyboard.flat().map((b) => b.text);
  for (const b of ['Take Chat', 'Assign Agent', 'Reply', 'Resolve', 'Pending', 'Note', 'History']) assert.ok(buttons.some((x) => x.includes(b)), b);
  const cardId = (await c.db('telegram_links').where({ conversation_id: m.body.conversation_id, kind: 'message' }).first()).tg_message_id;

  // Take Chat → card redrawn with the agent; a second person cannot take it.
  await press(john, 't:1', cardId);
  assert.match(lastCall('editMessageText').payload.text, /👤 <a href="tg:\/\/user\?id=11">Kasun<\/a>/);
  await press(amali, 't:1', cardId);
  assert.match(lastCall('answerCallbackQuery').payload.text, /Already taken by Kasun/);
  assert.equal(lastCall('answerCallbackQuery').payload.show_alert, true);
  // Same update delivered twice → processed once.
  const before = calls.length;
  await telegram.processUpdate(await integ(), { update_id: upd - 1, callback_query: { id: 'dup', from: amali, data: 't:1', message: { message_id: cardId, chat: { id: G } } } });
  assert.equal(calls.length, before);

  // Assign Agent → member list → transfer to Amali.
  await press(john, 'as:1', cardId);
  const picker = lastCall('editMessageReplyMarkup').payload.reply_markup.inline_keyboard.flat();
  const amaliBtn = picker.find((b) => b.text.includes('Amali'));
  assert.ok(amaliBtn);
  await press(john, amaliBtn.callback_data, cardId);
  assert.match(lastCall('sendMessage').payload.text, /transferred to <a href="tg:\/\/user\?id=12">Amali<\/a>/);

  // Reply button → prompt → answer reaches the customer.
  await press(amali, 'r:1', cardId);
  const prompt = lastCall('sendMessage');
  assert.equal(prompt.payload.reply_markup.force_reply, true);
  const promptId = (await c.db('telegram_links').where({ kind: 'reply_prompt', conversation_id: m.body.conversation_id }).first()).tg_message_id;
  await say(amali, 'Sure! Our cloud POS starts at Rs. 2,900/month.', promptId);
  const hist = await c.request.get(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', s.body.visitor_token);
  const answer = hist.body.messages.find((x) => x.sender_type === 'agent' && x.body.includes('Rs. 2,900'));
  assert.equal(answer.author.name, 'Amali'); // the customer sees who answered

  // Note button → internal note, NOT visible to the customer.
  await press(amali, 'n:1', cardId);
  const noteId = (await c.db('telegram_links').where({ kind: 'note_prompt', conversation_id: m.body.conversation_id }).first()).tg_message_id;
  await say(amali, 'Hot lead, call tomorrow', noteId);
  const notes = await c.db('messages').where({ conversation_id: m.body.conversation_id, is_internal_note: true });
  assert.equal(notes.length, 1);
  const hist2 = await c.request.get(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', s.body.visitor_token);
  assert.ok(!JSON.stringify(hist2.body).includes('Hot lead'));

  // Pending, Resolve, Reopen, History.
  await press(amali, 'p:1', cardId);
  assert.equal((await c.db('conversations').where({ id: m.body.conversation_id }).first()).status, 'pending');
  await press(amali, 'rs:1', cardId);
  assert.equal((await c.db('conversations').where({ id: m.body.conversation_id }).first()).status, 'closed');
  assert.match(lastCall('editMessageText').payload.text, /✅ Resolved/);
  assert.ok(lastCall('editMessageText').payload.reply_markup.inline_keyboard.flat().some((b) => b.text.includes('Reopen')));
  await press(amali, 'ro:1', cardId);
  assert.equal((await c.db('conversations').where({ id: m.body.conversation_id }).first()).status, 'open');
  await press(amali, 'h:1', cardId);
  assert.match(lastCall('sendMessage').payload.text, /History of chat #1/);
  assert.match(lastCall('sendMessage').payload.text, /Rs\. 2,900/);

  // Buttons from another chat are refused.
  await telegram.processUpdate(await integ(), { update_id: upd++, callback_query: { id: 'x', from: amali, data: 'rs:1', message: { message_id: cardId, chat: { id: -999 } } } });
  assert.match(lastCall('answerCallbackQuery').payload.text, /not linked/);
});

test('telegram: pressing Reply/Note routes the next typed messages to that chat (without using the reply box)', async () => {
  const t = await newTenant('TgFocus');
  const site = (await addWebsite(t, 'Shop')).body.website;
  const TOKEN = '555555:EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE';
  const con = await t.api('post', '/telegram').send({ bot_token: TOKEN });
  const integ = () => c.db('integrations').where({ id: con.body.id }).first();
  const G = -500;
  let upd = 20000; let mid = 900;
  const suresh = { id: 21, first_name: 'Suresh', username: 'suresh' };
  const say = async (from, text, replyTo) => telegram.processUpdate(await integ(), { update_id: upd++, message: { message_id: mid++, from, chat: { id: G, type: 'group' }, text, ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}) } });
  const press = async (from, data, cardId) => telegram.processUpdate(await integ(), { update_id: upd++, callback_query: { id: `cq${upd}`, from, data, message: { message_id: cardId, chat: { id: G, type: 'group' } } } });
  await say(suresh, `/connect ${con.body.connect_command.split(' ')[1]}`);

  const visitor = async (name, body) => {
    const s = await c.request.post(`/widget/v1/${site.widget_key}/session`).send({ name });
    const m = await c.request.post(`/widget/v1/${site.widget_key}/messages`).set('x-visitor-token', s.body.visitor_token).send({ body });
    await settle();
    const link = await c.db('telegram_links').where({ conversation_id: m.body.conversation_id, kind: 'message' }).first();
    return { conv: m.body.conversation_id, card: link.tg_message_id };
  };
  const agentMsgs = async (conv) => (await c.db('messages').where({ conversation_id: conv, sender_type: 'agent', is_internal_note: false })).map((x) => x.body);
  const old = await visitor('Old customer', 'hello');
  await press(suresh, 't:1', old.card); // Suresh takes chat #1 (as happened in the field report)
  const john = await visitor('John', 'Need POS info');

  // Suresh presses Reply on John's card, then types in the normal box (not as a reply to the prompt).
  await press(suresh, 'r:2', john.card);
  await say(suresh, 'Hi John');
  await say(suresh, 'Our plans start at Rs. 2,900');
  assert.deepEqual(await agentMsgs(john.conv), ['Hi John', 'Our plans start at Rs. 2,900']);
  assert.deepEqual(await agentMsgs(old.conv), []);

  // Note button: the next typed message is an internal note, then typing goes back to John.
  await press(suresh, 'n:2', john.card);
  await say(suresh, 'Wants a demo');
  assert.equal((await c.db('messages').where({ conversation_id: john.conv, is_internal_note: true })).length, 1);
  await say(suresh, 'Shall I book a demo?');
  assert.deepEqual(await agentMsgs(john.conv), ['Hi John', 'Our plans start at Rs. 2,900', 'Shall I book a demo?']);
  assert.deepEqual(await agentMsgs(old.conv), []);

  // Pressing Reply on the old chat switches the focus back.
  await press(suresh, 'r:1', old.card);
  await say(suresh, 'Sorry for the wait');
  assert.deepEqual(await agentMsgs(old.conv), ['Sorry for the wait']);

  // Old cards (no stored message id) redraw with the customer's latest message, not an empty one.
  await c.db('telegram_links').where({ tg_message_id: old.card }).update({ message_id: null });
  await press(suresh, 'p:1', old.card);
  const edit = calls.filter((x) => x.token === TOKEN && x.method === 'editMessageText').at(-1);
  assert.match(edit.payload.text, /<b>Message:<\/b> hello/);
});
