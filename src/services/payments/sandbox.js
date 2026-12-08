import { config } from '../../config.js';
import { hmacHex, safeEqual } from '../../lib/crypto.js';
import { badRequest } from '../../lib/errors.js';

/**
 * Sandbox provider for development, demos and automated tests. Simulates a hosted checkout
 * page and signed webhooks. Disabled in production unless PAYMENT_SANDBOX_ENABLED=true.
 */
export const sandboxSign = (body) => hmacHex(`sandbox:${config.jwtSecret}`, body);

export const sandboxAdapter = {
  code: 'sandbox',
  label: 'Test card (sandbox)',
  currencies: ['USD', 'LKR', 'EUR', 'GBP'],
  enabled: () => config.payments.sandbox,
  async createCheckout({ invoice, returnUrl }) {
    const sig = sandboxSign(invoice.id);
    return { type: 'redirect', url: `/billing/sandbox-checkout?invoice=${invoice.id}&sig=${sig}&return=${encodeURIComponent(returnUrl || '/app#/billing')}` };
  },
  parseWebhook(req) {
    const raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : JSON.stringify(req.body);
    if (!safeEqual(req.get('x-sandbox-signature') || '', sandboxSign(raw))) throw badRequest('Invalid signature');
    const e = JSON.parse(raw);
    return [{ event_id: e.id, type: e.type, invoice_id: e.invoice_id, provider_payment_id: e.payment_id, amount: e.amount, currency: e.currency, failure_reason: e.failure_reason, raw: e }];
  },
  async refund() { /* simulated */ },
};
