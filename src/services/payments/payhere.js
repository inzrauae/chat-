import { config } from '../../config.js';
import { md5, safeEqual } from '../../lib/crypto.js';
import { badRequest } from '../../lib/errors.js';

/**
 * PayHere (Sri Lanka) — https://support.payhere.lk/api-&-mobile-sdk/checkout-api
 * Checkout is a signed form POST; payment results arrive on notify_url as form data
 * signed with md5sig. Supports LKR and USD (merchant eligibility permitting).
 */
const cfg = () => config.payments.payhere;
const secretHash = () => md5(cfg().secret).toUpperCase();
const amountStr = (minor) => (minor / 100).toFixed(2);

export function payhereCheckoutHash(orderId, amountMinor, currency) {
  return md5(`${cfg().merchantId}${orderId}${amountStr(amountMinor)}${currency}${secretHash()}`).toUpperCase();
}
export function payhereNotifySig({ merchant_id, order_id, payhere_amount, payhere_currency, status_code }) {
  return md5(`${merchant_id}${order_id}${payhere_amount}${payhere_currency}${status_code}${secretHash()}`).toUpperCase();
}

export const payhereAdapter = {
  code: 'payhere',
  label: 'PayHere (cards, eZ Cash, mCash, bank)',
  currencies: ['LKR', 'USD'],
  enabled: () => !!(cfg().merchantId && cfg().secret),
  async createCheckout({ invoice, org, user, returnUrl }) {
    const [first, ...rest] = (user?.name || org.name).split(' ');
    const billing = JSON.parse(org.billing_details || '{}');
    return {
      type: 'form',
      action: cfg().sandbox ? 'https://sandbox.payhere.lk/pay/checkout' : 'https://www.payhere.lk/pay/checkout',
      fields: {
        merchant_id: cfg().merchantId,
        return_url: `${config.appUrl}${returnUrl || '/app#/billing'}`,
        cancel_url: `${config.appUrl}/app#/billing`,
        notify_url: `${config.appUrl}/api/webhooks/payhere`,
        order_id: invoice.id,
        items: `Invoice ${invoice.number}`,
        currency: invoice.currency,
        amount: amountStr(invoice.total),
        first_name: first, last_name: rest.join(' ') || '-',
        email: billing.email || user?.email || '', phone: billing.phone || '0000000000',
        address: billing.address || '-', city: billing.city || '-', country: billing.country || org.country || 'LK',
        hash: payhereCheckoutHash(invoice.id, invoice.total, invoice.currency),
      },
    };
  },
  parseWebhook(req) {
    const b = req.body || {};
    if (b.merchant_id !== cfg().merchantId || !safeEqual(String(b.md5sig || '').toUpperCase(), payhereNotifySig(b))) throw badRequest('Invalid PayHere signature');
    const code = String(b.status_code);
    const type = code === '2' ? 'payment.succeeded' : code === '-2' || code === '-1' ? 'payment.failed' : code === '-3' ? 'payment.refunded' : null;
    if (!type) return []; // pending (0): wait for the final notification
    return [{
      event_id: `${b.payment_id}:${code}:${b.message_type || ''}`, type, invoice_id: b.order_id, subscription_ref: b.subscription_id || null,
      provider_payment_id: String(b.payment_id), amount: Math.round(Number(b.payhere_amount) * 100), currency: b.payhere_currency,
      failure_reason: b.status_message, raw: b,
    }];
  },
};
