import { config } from '../../config.js';
import { hmacHex, safeEqual } from '../../lib/crypto.js';
import { badRequest } from '../../lib/errors.js';

/**
 * Stripe (international) via hosted Checkout Sessions. One session per invoice; the
 * invoice id travels in metadata so the webhook can settle it. Raw body is required
 * for signature verification (see routes/webhooks.js).
 */
const cfg = () => config.payments.stripe;

async function stripe(path, params, method = 'POST') {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method, headers: { authorization: `Bearer ${cfg().secretKey}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: method === 'POST' ? new URLSearchParams(params) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw badRequest(json.error?.message || 'Stripe request failed');
  return json;
}

export function verifyStripeSignature(rawBody, header, secret, toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000)) {
  const parts = Object.fromEntries(String(header || '').split(',').map((kv) => kv.split('=')));
  if (!parts.t || !parts.v1) return false;
  if (Math.abs(nowSec - Number(parts.t)) > toleranceSec) return false;
  return safeEqual(parts.v1, hmacHex(secret, `${parts.t}.${rawBody}`));
}

export const stripeAdapter = {
  code: 'stripe',
  label: 'Card (Stripe)',
  currencies: ['USD', 'EUR', 'GBP', 'AUD', 'CAD', 'SGD', 'INR'],
  enabled: () => !!(cfg().secretKey && cfg().webhookSecret),
  async createCheckout({ invoice, user, returnUrl }) {
    const s = await stripe('checkout/sessions', {
      mode: 'payment', client_reference_id: invoice.id, 'metadata[invoice_id]': invoice.id, 'payment_intent_data[metadata][invoice_id]': invoice.id,
      customer_email: user?.email || '', success_url: `${config.appUrl}${returnUrl || '/app#/billing'}`, cancel_url: `${config.appUrl}/app#/billing`,
      'line_items[0][quantity]': '1', 'line_items[0][price_data][currency]': invoice.currency.toLowerCase(),
      'line_items[0][price_data][unit_amount]': String(invoice.total), 'line_items[0][price_data][product_data][name]': `Invoice ${invoice.number}`,
    });
    return { type: 'redirect', url: s.url };
  },
  parseWebhook(req) {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body);
    if (!verifyStripeSignature(raw, req.get('stripe-signature'), cfg().webhookSecret)) throw badRequest('Invalid Stripe signature');
    const evt = JSON.parse(raw); const o = evt.data?.object || {};
    if (evt.type === 'checkout.session.completed' && o.payment_status === 'paid') {
      return [{ event_id: evt.id, type: 'payment.succeeded', invoice_id: o.metadata?.invoice_id, provider_payment_id: o.payment_intent || o.id, amount: o.amount_total, currency: String(o.currency).toUpperCase(), raw: evt }];
    }
    if (evt.type === 'payment_intent.payment_failed') {
      return [{ event_id: evt.id, type: 'payment.failed', invoice_id: o.metadata?.invoice_id, provider_payment_id: `${o.id}:failed:${evt.id}`, amount: o.amount, currency: String(o.currency).toUpperCase(), failure_reason: o.last_payment_error?.message, raw: evt }];
    }
    return [];
  },
  async refund(payment, amount) { await stripe('refunds', { payment_intent: payment.provider_payment_id, amount: String(amount) }); },
};
