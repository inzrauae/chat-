import express from 'express';
import { Router } from '../middleware.js';
import { getAdapter } from '../../services/payments/index.js';
import { settleInvoice, recordFailedPayment, createInvoice } from '../../services/billing.js';
import { db, toJson, now, fromJson } from '../../db/index.js';
import { uuid } from '../../lib/crypto.js';
import { handleWebhook as telegramWebhook } from '../../services/telegram.js';
import { verifyWebhook as whatsappVerify, handleWebhook as whatsappWebhook } from '../../services/whatsapp.js';
import { verifyWebhook as metaVerify, handleWebhook as metaWebhook } from '../../services/metamsg.js';
import { handleSns } from '../../services/ses.js';

/**
 * Incoming payment provider webhooks. Signature verification happens in each adapter;
 * settlement is idempotent (see billing.settleInvoice), so provider retries are harmless.
 */
const r = Router();
r.post('/stripe', express.raw({ type: '*/*', limit: '1mb' }), handler('stripe'));
r.post('/sandbox', express.text({ type: '*/*', limit: '1mb' }), handler('sandbox'));
r.post('/payhere', express.urlencoded({ extended: false }), handler('payhere'));
// Telegram bot updates (verified with the secret token we registered via setWebhook). Always 200 so Telegram does not retry forever.
r.post('/telegram/:id', express.json({ limit: '1mb' }), async (req, res) => {
  try {
    const ok = await telegramWebhook(req.params.id, req.get('x-telegram-bot-api-secret-token'), req.body);
    res.status(ok ? 200 : 403).json({ ok });
  } catch (e) { console.error('[telegram] webhook failed:', e.message); res.json({ ok: true }); }
});
// Amazon SNS: SES bounces and complaints (and the one-time subscription confirmation). SNS posts JSON as text/plain and signs it.
r.post('/ses/:token', express.text({ type: '*/*', limit: '256kb' }), async (req, res) => {
  try { res.status(await handleSns(req.params.token, req.body)).end(); } catch (e) { console.error('[ses] sns failed:', e.message); res.status(500).end(); }
});
// WhatsApp Cloud API (Meta). GET = one-time verification when the webhook URL is saved in Meta; POST = messages, signed with the app secret.
r.get('/whatsapp', async (req, res) => {
  const challenge = await whatsappVerify(req.query);
  if (challenge === null) return res.status(403).send('Verify token does not match');
  res.type('text/plain').send(challenge);
});
/**
 * What Meta sends besides messages (e.g. call events of a number shared with the WhatsApp Business app): only the kinds of
 * fields and call events are logged, never message text or phone numbers, to see which events arrive.
 */
function logEventShape(raw) {
  try {
    for (const e of JSON.parse(raw.toString('utf8')).entry || []) for (const ch of e.changes || []) {
      const v = ch.value || {};
      const callStatuses = (v.statuses || []).filter((s) => s.type && s.type !== 'message');
      if (['messages', 'smb_message_echoes'].includes(ch.field) && !v.calls && !callStatuses.length) continue;
      const calls = (v.calls || []).map((c) => ({ event: c.event, direction: c.direction, status: c.status, session: !!c.session, duration: c.duration, keys: Object.keys(c).join(',') }));
      console.log(`[whatsapp] webhook field "${ch.field}": ${JSON.stringify({ keys: Object.keys(v).join(','), calls, statuses: callStatuses.map((s) => ({ type: s.type, status: s.status })) })}`);
    }
  } catch { /* not JSON: handled below */ }
}
r.post('/whatsapp', express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
  try {
    if (Buffer.isBuffer(req.body)) logEventShape(req.body);
    const ok = await whatsappWebhook(Buffer.isBuffer(req.body) ? req.body : Buffer.from(''), req.get('x-hub-signature-256'));
    res.sendStatus(ok ? 200 : 403);
  } catch (e) { console.error('[whatsapp] webhook failed:', e.message); res.sendStatus(200); }
});
// Facebook Messenger + Instagram Direct (Meta Messenger Platform): same handshake and signing as WhatsApp.
r.get('/meta', async (req, res) => {
  const challenge = await metaVerify(req.query);
  if (challenge === null) return res.status(403).send('Verify token does not match');
  res.type('text/plain').send(challenge);
});
r.post('/meta', express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
  try {
    const ok = await metaWebhook(Buffer.isBuffer(req.body) ? req.body : Buffer.from(''), req.get('x-hub-signature-256'));
    res.sendStatus(ok ? 200 : 403);
  } catch (e) { console.error('[meta] webhook failed:', e.message); res.sendStatus(200); }
});

function handler(code) {
  return async (req, res) => {
    const adapter = getAdapter(code, null, { allowDisabled: false });
    const events = adapter.parseWebhook(req); // throws 400 on bad signature
    const results = [];
    for (const e of events) {
      let invoiceId = e.invoice_id;
      // Provider-initiated recurring charge without our invoice id: attach it to the subscription's open renewal invoice (or create one).
      if (!invoiceId && e.subscription_ref) {
        const sub = await db('subscriptions').where({ provider: code, provider_ref: e.subscription_ref, is_current: true }).first();
        if (sub) {
          const open = await db('invoices').where({ subscription_id: sub.id, status: 'open' }).first();
          invoiceId = open?.id || (await createInvoice({ orgId: sub.org_id, subscriptionId: sub.id, currency: e.currency, lines: [{ description: 'Recurring charge', amount: e.amount }], subtotal: e.amount, total: e.amount, action: { type: 'renew', subscription_id: sub.id } })).id;
        }
      }
      if (e.type === 'payment.succeeded') {
        const out = await settleInvoice(invoiceId, { provider: code, providerPaymentId: e.provider_payment_id, amount: e.amount, currency: e.currency, eventId: e.event_id, raw: e.raw });
        if (out.status === 'applied' && e.subscription_ref) await db('subscriptions').where({ org_id: out.org_id, is_current: true }).update({ provider_ref: e.subscription_ref });
        results.push(out.status);
      } else if (e.type === 'payment.failed') {
        results.push((await recordFailedPayment({ invoiceId, provider: code, providerPaymentId: e.provider_payment_id, amount: e.amount, currency: e.currency, reason: e.failure_reason, eventId: e.event_id, raw: e.raw })).status);
      } else if (e.type === 'payment.refunded') {
        const p = await db('payments').where({ provider: code, provider_payment_id: e.provider_payment_id }).first();
        if (p && p.status !== 'refunded') await db('payments').where({ id: p.id }).update({ status: 'refunded', refunded_amount: p.amount, updated_at: now() });
        results.push('refunded');
      }
    }
    if (!events.length) await db('payment_events').insert({ id: uuid(), provider: code, event_id: `ignored-${uuid()}`, payload: toJson(fromJson(JSON.stringify(req.body), null)), result: 'ignored', created_at: now() }).catch(() => {});
    res.json({ received: true, results });
  };
}
export default r;
