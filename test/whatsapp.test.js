process.env.WHATSAPP_HOTLINE = '0772718001';

const { test, before, after } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { setup, teardown, newTenant, subscribe, addWebsite } = await import('./helpers.js');

let c; let chat;
before(async () => { c = await setup(); chat = await import('../src/services/chat.js'); });
after(teardown);

async function visitorSays(website, body, name) {
  const { visitor } = await chat.identifyVisitor(website, { name });
  return chat.visitorMessage(website, visitor, { body });
}
const welcomes = (convId) => c.db('messages').where({ conversation_id: convId, sender_type: 'bot' }).where('body', 'like', '%wa.me%').orderBy('created_at');

test('welcome: sent instantly after the first message, with the visitor name, website name and WhatsApp link', async () => {
  const t = await newTenant('Wa');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'POSSystem.lk', 'https://possystem.lk')).body.website;
  const website = await c.db('websites').where({ id: site.id }).first();
  const { conversation } = await visitorSays(website, 'Hello, I need help with my POS', 'Kamal');
  const [w] = await welcomes(conversation.id); // no waiting: it is there as soon as the message is processed
  assert.ok(w, 'welcome sent');
  assert.match(w.body, /^Please hold on, or connect with us on WhatsApp 👇\nhttps:\/\/wa\.me\//);
  assert.match(w.body, /https:\/\/wa\.me\/94772718001\?text=/);
  assert.match(decodeURIComponent(w.body), /Hi POSSystem\.lk! I came from your website chat\. My name is Kamal\./);

  await visitorSays(website, 'Anyone there?', 'Kamal');
  assert.equal((await welcomes(conversation.id)).length, 1, 'only once per conversation');
  const ov = await t.api('get', '/overview');
  assert.ok(ov.body.waiting.some((x) => x.id === conversation.id), 'still waiting for a human reply');
});

test('welcome: works without a name, uses a custom message, and can be switched off', async () => {
  const t = await newTenant('Wb');
  await subscribe(t, 'business');
  const site = (await addWebsite(t, 'e-SMS.lk', 'https://e-sms.lk')).body.website;
  let website = await c.db('websites').where({ id: site.id }).first();
  const { conversation } = await visitorSays(website, 'Hi');
  assert.match((await welcomes(conversation.id))[0].body, /^Please hold on, or connect with us on WhatsApp/);

  await t.api('put', `/websites/${site.id}/widget`).send({ whatsapp_message: 'Ayubowan {name}, thanks for contacting {website}!' });
  website = await c.db('websites').where({ id: site.id }).first();
  const { conversation: c2 } = await visitorSays(website, 'Hello', 'Nimal');
  assert.match((await welcomes(c2.id))[0].body, /^Ayubowan Nimal, thanks for contacting e-SMS\.lk!\nhttps:\/\/wa\.me\//);

  assert.equal((await t.api('put', `/websites/${site.id}/widget`).send({ whatsapp_fallback: false })).status, 200);
  website = await c.db('websites').where({ id: site.id }).first();
  const { conversation: c3 } = await visitorSays(website, 'Hello again', 'Sunil');
  assert.equal((await welcomes(c3.id)).length, 0);
  assert.equal((await t.api('put', `/websites/${site.id}/widget`).send({ whatsapp_number: 'call me' })).status, 400, 'number is validated');
});
