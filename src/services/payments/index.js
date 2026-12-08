import { badRequest } from '../../lib/errors.js';
import { sandboxAdapter } from './sandbox.js';
import { payhereAdapter } from './payhere.js';
import { stripeAdapter } from './stripe.js';

/**
 * Payment provider registry. Each adapter is independent and implements:
 *   code, label, currencies[], enabled()
 *   createCheckout({ invoice, org, user, returnUrl }) -> { type: 'redirect', url } | { type: 'form', action, fields }
 *   parseWebhook(req) -> normalised events [{ event_id, type: 'payment.succeeded'|'payment.failed'|'payment.refunded',
 *                         invoice_id?, subscription_ref?, provider_payment_id, amount, currency, failure_reason? }]
 *   refund?(payment, amount)
 * Adding a provider = adding one file and registering it here.
 */
export const adapters = [payhereAdapter, stripeAdapter, sandboxAdapter];

export function availableProviders(currency) {
  return adapters.filter((a) => a.enabled() && (!currency || a.currencies.includes(currency))).map((a) => ({ code: a.code, label: a.label, currencies: a.currencies }));
}

export function getAdapter(code, currency, { allowDisabled = false } = {}) {
  if (code === 'manual' || code === 'none') return null;
  const list = adapters.filter((a) => (allowDisabled || a.enabled()) && (!currency || a.currencies.includes(currency)));
  const a = code ? list.find((x) => x.code === code) : list[0];
  if (!a) {
    if (allowDisabled) return null;
    throw badRequest(code ? `Payment provider "${code}" is not available for ${currency}.` : `No payment provider is configured for ${currency}.`);
  }
  return a;
}
