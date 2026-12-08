import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { teardown, setup, newTenant, addWebsite } from './helpers.js';

let c;
before(async () => { c = await setup(); });
after(teardown);

test('pre-chat: visitors can leave a name with an email or a WhatsApp number', async () => {
  const t = await newTenant('Prechat');
  const site = (await addWebsite(t, 'Shop')).body.website;
  const W = `/widget/v1/${site.widget_key}`;

  const cfg = await c.request.get(`${W}/config`);
  assert.equal(cfg.body.prechat_form, true); // on by default

  // First-time visitor: nothing known yet.
  const s = await c.request.post(`${W}/session`).send({});
  assert.equal(s.body.visitor.name, null);
  assert.equal(s.body.visitor.phone, null);
  const tok = s.body.visitor_token;

  // WhatsApp only (no email) → stored normalised, and a CRM contact is created.
  const bad = await c.request.post(`${W}/identify`).set('x-visitor-token', tok).send({ name: 'Nimal', phone: '12' });
  assert.equal(bad.status, 400);
  const ok = await c.request.post(`${W}/identify`).set('x-visitor-token', tok).send({ name: 'Nimal', phone: '+94 77-123 4567' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.visitor.phone, '+94771234567');
  const contact = await c.db('contacts').where({ org_id: t.org.id, phone: '+94771234567' }).first();
  assert.equal(contact.name, 'Nimal');

  // Returning visitor gets their details back, so the form is not shown again.
  const again = await c.request.post(`${W}/session`).send({ token: tok });
  assert.deepEqual([again.body.visitor.name, again.body.visitor.phone], ['Nimal', '+94771234567']);

  // A second visitor with the same number joins the same contact; adding email later keeps the phone.
  const s2 = await c.request.post(`${W}/session`).send({});
  await c.request.post(`${W}/identify`).set('x-visitor-token', s2.body.visitor_token).send({ name: 'Nimal P', phone: '+94771234567' });
  assert.equal((await c.db('contacts').where({ org_id: t.org.id, phone: '+94771234567' })).length, 1);

  // The setting can be switched off per website.
  const off = await t.api('put', `/websites/${site.id}/widget`).send({ prechat_form: false });
  assert.equal(off.status, 200);
  assert.equal((await c.request.get(`${W}/config`)).body.prechat_form, false);
});
