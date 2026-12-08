import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid, randomString } from '../lib/crypto.js';
import { addInterval, addDays, clock, period, DAY } from '../lib/clock.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { getSetting, toUsd } from '../lib/settings.js';
import { currentSubscription, parsePlan } from './entitlements.js';
import { setLifecycle } from './orgs.js';
import { notifyOrgAdmins } from './notifications.js';
import { getAdapter } from './payments/index.js';
import { recordCommission, reverseCommission } from './affiliates.js';

// ------------------------------------------------------------------ catalogue helpers

export async function getPlanByCode(code, trx = db) { return parsePlan(await trx('plans').where({ code }).first()); }
export async function getPlanById(id, trx = db) { return parsePlan(await trx('plans').where({ id }).first()); }

export async function planPrice(planId, currency, interval, trx = db) {
  return trx('plan_prices').where({ plan_id: planId, currency, interval, is_active: true }).first();
}

export async function listPublicPlans() {
  const plans = (await db('plans').where({ is_public: true, is_active: true }).orderBy('sort_order')).map(parsePlan);
  const prices = await db('plan_prices').whereIn('plan_id', plans.map((p) => p.id)).where({ is_active: true });
  return plans.map((p) => ({
    code: p.code, name: p.name, description: p.description, is_free: p.is_free, contact_sales: p.contact_sales, pricing_model: p.pricing_model,
    trial_days: p.trial_days, features: p.features, limits: p.limits, highlights: p.highlights,
    prices: prices.filter((x) => x.plan_id === p.id).map((x) => ({ currency: x.currency, interval: x.interval, amount: x.amount })),
  }));
}

/** Recurring amount per interval for a subscription, in its own currency (minor units). */
export async function subscriptionAmount(sub, plan, trx = db) {
  if (!sub || !plan || plan.is_internal || plan.is_free) return 0;
  let amt = sub.custom_amount ?? (sub.unit_amount * (plan.pricing_model === 'per_agent' ? sub.quantity : 1));
  const addons = fromJson(sub.addons, []).filter((a) => !a.period);
  if (addons.length) {
    const defs = await trx('addons').whereIn('code', addons.map((a) => a.code)).where({ kind: 'recurring' });
    for (const a of addons) {
      const d = defs.find((x) => x.code === a.code);
      const monthly = fromJson(d?.prices, {})[sub.currency] || 0;
      amt += monthly * (a.quantity || 1) * (sub.interval === 'year' ? 10 : 1); // annual add-ons priced like annual plans (2 months free)
    }
  }
  return amt;
}

/** Normalised monthly recurring revenue in USD cents. Excludes internal/demo orgs and non-paying states. */
export async function subscriptionMrrUsd(sub, trx = db) {
  if (!sub || !['active', 'past_due', 'grace'].includes(sub.status) || sub.interval === 'lifetime') return 0;
  const org = await trx('organizations').where({ id: sub.org_id }).first();
  if (!org || org.is_internal || org.is_demo) return 0;
  const plan = await getPlanById(sub.plan_id, trx);
  let amt = await subscriptionAmount(sub, plan, trx);
  if (sub.coupon_id && (sub.coupon_months_left === null || sub.coupon_months_left > 0)) {
    const c = await trx('coupons').where({ id: sub.coupon_id }).first();
    if (c && c.duration !== 'once') amt = applyCoupon(c, amt, sub.currency).total;
  }
  const monthly = sub.interval === 'year' ? amt / 12 : amt;
  return toUsd(Math.round(monthly), sub.currency, trx);
}

async function recordEvent(trx, orgId, subscriptionId, type, planCode, before, after) {
  await trx('subscription_events').insert({ id: uuid(), org_id: orgId, subscription_id: subscriptionId, type, plan_code: planCode,
    mrr_before_usd: before || 0, mrr_after_usd: after || 0, occurred_at: now(), created_at: now() });
}

// ------------------------------------------------------------------ coupons

export async function findCoupon(code, planCode, currency) {
  if (!code) return null;
  const c = await db('coupons').whereRaw('lower(code) = ?', [String(code).toLowerCase()]).first();
  if (!c || !c.is_active) throw badRequest('This coupon code is not valid.');
  if (c.valid_until && c.valid_until < now()) throw badRequest('This coupon has expired.');
  if (c.max_redemptions && c.redeemed_count >= c.max_redemptions) throw badRequest('This coupon has been fully redeemed.');
  const plans = fromJson(c.plan_codes, null);
  if (plans && planCode && !plans.includes(planCode)) throw badRequest('This coupon does not apply to the selected plan.');
  if (c.amount_off && c.currency && currency && c.currency !== currency) throw badRequest(`This coupon is only valid for ${c.currency} payments.`);
  return c;
}
export function applyCoupon(c, amount) {
  if (!c) return { discount: 0, total: amount };
  const discount = Math.min(amount, c.percent_off ? Math.round(amount * c.percent_off / 100) : (c.amount_off || 0));
  return { discount, total: amount - discount };
}

// ------------------------------------------------------------------ quotes & checkout

async function remainingCredit(sub, trx = db) {
  if (!sub || !['active', 'past_due', 'grace'].includes(sub.status) || !sub.current_period_end || sub.interval === 'lifetime') return 0;
  const plan = await getPlanById(sub.plan_id, trx);
  const amount = await subscriptionAmount(sub, plan, trx);
  if (!amount) return 0;
  const start = new Date(sub.current_period_start).getTime(); const end = new Date(sub.current_period_end).getTime();
  const left = Math.max(0, end - clock.now().getTime());
  return Math.floor(amount * (left / Math.max(1, end - start)));
}

/**
 * Price a plan change. Upgrades are charged now with a prorated credit for the unused
 * part of the current period; downgrades are scheduled for the end of the period.
 */
export async function quote(orgId, { planCode, interval = 'month', currency, quantity = 1, couponCode }) {
  const plan = await getPlanByCode(planCode);
  if (!plan || !plan.is_active) throw notFound('Plan not available');
  if (plan.is_internal) throw forbidden('This plan can only be assigned by the platform.');
  if (plan.contact_sales) throw badRequest('Please contact sales for this plan.');
  const org = await db('organizations').where({ id: orgId }).first();
  currency ||= org.default_currency || 'USD';
  if (!(await getSetting('currencies')).includes(currency)) throw badRequest('Unsupported currency');
  const sub = await currentSubscription(orgId);
  const currentPlan = sub ? await getPlanById(sub.plan_id) : null;

  if (plan.is_free) return { kind: 'downgrade', plan, interval: 'month', currency, quantity: 1, lines: [], subtotal: 0, discount: 0, credit: 0, total: 0 };

  const price = await planPrice(plan.id, currency, interval);
  if (!price) throw badRequest(`${plan.name} is not available for ${interval}ly billing in ${currency}.`);
  quantity = plan.pricing_model === 'per_agent' ? Math.max(1, Number(quantity) || 1) : 1;
  const subtotal = price.amount * quantity;
  const coupon = await findCoupon(couponCode, plan.code, currency);
  const { discount } = applyCoupon(coupon, subtotal);

  // Downgrade detection: compare normalised monthly value in USD.
  const curAmt = sub && currentPlan ? await subscriptionAmount(sub, currentPlan) : 0;
  const curMonthlyUsd = await toUsd(sub?.interval === 'year' ? curAmt / 12 : curAmt, sub?.currency || 'USD');
  const newMonthlyUsd = await toUsd(interval === 'year' ? subtotal / 12 : subtotal, currency);
  const isPaidActive = sub && ['active'].includes(sub.status) && curAmt > 0;
  if (isPaidActive && newMonthlyUsd < curMonthlyUsd) {
    return { kind: 'downgrade', plan, interval, currency, quantity, lines: [], subtotal, discount, credit: 0, total: 0, coupon, effective_at: sub.current_period_end };
  }
  const credit = sub && sub.currency === currency ? await remainingCredit(sub) : 0;
  const lines = [{ description: `${plan.name} plan (${interval === 'year' ? 'annual' : interval === 'lifetime' ? 'lifetime' : 'monthly'}${quantity > 1 ? `, ${quantity} agents` : ''})`, amount: subtotal }];
  if (discount) lines.push({ description: `Discount (${coupon.code})`, amount: -discount });
  if (credit) lines.push({ description: 'Credit for unused time on current plan', amount: -credit });
  return { kind: sub && curAmt > 0 ? 'upgrade' : 'new', plan, price, interval, currency, quantity, lines, subtotal, discount, credit, total: Math.max(0, subtotal - discount - credit), coupon };
}

async function nextInvoiceNumber() { return `INV-${period().replace('-', '')}-${randomString(6).toUpperCase()}`; }

export async function createInvoice({ orgId, subscriptionId = null, currency, lines, subtotal, discount = 0, credit = 0, total, action, couponId = null, dueDays = 0 }, trx = db) {
  const inv = { id: uuid(), org_id: orgId, subscription_id: subscriptionId, number: await nextInvoiceNumber(), currency, subtotal, discount, credit, total,
    status: 'open', lines: toJson(lines), action: toJson(action), coupon_id: couponId, due_at: addDays(clock.now(), dueDays).toISOString(), created_at: now() };
  await trx('invoices').insert(inv);
  return inv;
}

/**
 * Start a plan change. Returns either an applied change (downgrades, zero-total) or a
 * provider checkout for an open invoice. Features only change once payment is confirmed.
 */
export async function checkout(orgId, params, actor, { returnUrl } = {}) {
  if (!actor.email_verified_at) throw forbidden('Verify your email address before purchasing.');
  const q = await quote(orgId, params);
  if (q.kind === 'downgrade') return { applied: true, ...(await scheduleDowngrade(orgId, q, actor)) };
  const action = { type: 'subscribe', plan_id: q.plan.id, interval: q.interval, currency: q.currency, quantity: q.quantity, coupon_id: q.coupon?.id || null };
  const inv = await createInvoice({ orgId, currency: q.currency, lines: q.lines, subtotal: q.subtotal, discount: q.discount, credit: q.credit, total: q.total, action, couponId: q.coupon?.id });
  await audit({ orgId, actorId: actor.id, action: 'billing.checkout_started', targetType: 'invoice', targetId: inv.id, meta: { plan: q.plan.code, total: q.total, currency: q.currency } });
  if (q.total === 0) {
    await settleInvoice(inv.id, { provider: 'none', providerPaymentId: `zero-${inv.id}`, amount: 0, currency: inv.currency, eventId: `zero-${inv.id}` });
    return { applied: true, invoice_id: inv.id };
  }
  return { applied: false, invoice_id: inv.id, checkout: await checkoutForInvoice(inv.id, params.provider, actor, returnUrl) };
}

export async function checkoutForInvoice(invoiceId, providerCode, user, returnUrl) {
  const inv = await db('invoices').where({ id: invoiceId }).first();
  if (!inv || inv.status !== 'open') throw badRequest('Invoice is not payable');
  const adapter = getAdapter(providerCode, inv.currency);
  const org = await db('organizations').where({ id: inv.org_id }).first();
  return { provider: adapter.code, ...(await adapter.createCheckout({ invoice: inv, org, user, returnUrl })) };
}

export async function scheduleDowngrade(orgId, q, actor) {
  const sub = await currentSubscription(orgId);
  const paid = sub && sub.status === 'active' && sub.current_period_end && (await subscriptionAmount(sub, await getPlanById(sub.plan_id))) > 0;
  if (!paid) { // trial or free: switch immediately
    await db.transaction((trx) => switchPlanNow(trx, orgId, q.plan, { interval: q.interval, currency: q.currency, quantity: q.quantity, reason: 'downgraded' }));
    return { effective_at: now() };
  }
  await db('subscriptions').where({ id: sub.id }).update({ scheduled_plan_id: q.plan.id, scheduled_interval: q.interval, updated_at: now() });
  await audit({ orgId, actorId: actor.id, action: 'billing.downgrade_scheduled', targetType: 'subscription', targetId: sub.id, meta: { to: q.plan.code } });
  return { effective_at: sub.current_period_end, scheduled_plan: q.plan.code };
}

/** Replace the current subscription with a new one, immediately. Data is never deleted on downgrade. */
export async function switchPlanNow(trx, orgId, plan, { interval = 'month', currency = 'USD', quantity = 1, status = 'active', reason = 'activated', unitAmount, extra = {} } = {}) {
  const prev = await currentSubscription(orgId, trx);
  const before = prev ? await subscriptionMrrUsd(prev, trx) : 0;
  if (prev) await trx('subscriptions').where({ id: prev.id }).update({ is_current: false, status: prev.status === 'cancelled' ? 'cancelled' : 'replaced', updated_at: now() });
  const price = plan.is_free || plan.is_internal ? null : await planPrice(plan.id, currency, interval, trx);
  const start = clock.now();
  const sub = {
    id: uuid(), org_id: orgId, plan_id: plan.id, is_current: true, status, currency, interval, quantity,
    unit_amount: unitAmount ?? price?.amount ?? 0, current_period_start: start.toISOString(),
    current_period_end: plan.is_free || plan.is_internal ? null : addInterval(start, interval).toISOString(),
    addons: prev && !plan.is_free ? prev.addons : null, created_at: now(), ...extra,
  };
  await trx('subscriptions').insert(sub);
  const after = await subscriptionMrrUsd(sub, trx);
  await recordEvent(trx, orgId, sub.id, reason, plan.code, before, after);
  return sub;
}

export async function revertToFree(orgId, reason, trx = db) {
  const free = await getPlanByCode(await getSetting('default_free_plan', trx), trx);
  return switchPlanNow(trx, orgId, free, { reason });
}

// ------------------------------------------------------------------ trials

export async function startTrial(orgId, planCode, actor) {
  const org = await db('organizations').where({ id: orgId }).first();
  if (org.trial_used) throw conflict('This workspace has already used its free trial.');
  const plan = await getPlanByCode(planCode || await getSetting('default_trial_plan'));
  if (!plan || !plan.is_active || !plan.trial_days) throw badRequest('This plan does not offer a free trial.');
  const sub = await db.transaction(async (trx) => {
    const s = await switchPlanNow(trx, orgId, plan, { status: 'trialing', reason: 'trial_started', currency: org.default_currency || 'USD',
      extra: { trial_ends_at: addDays(clock.now(), plan.trial_days).toISOString(), current_period_end: addDays(clock.now(), plan.trial_days).toISOString() } });
    await trx('organizations').where({ id: orgId }).update({ trial_used: true });
    await setLifecycle(orgId, 'trial_active', { plan: plan.code }, trx);
    return s;
  });
  await audit({ orgId, actorId: actor?.id, action: 'billing.trial_started', targetType: 'subscription', targetId: sub.id, meta: { plan: plan.code } });
  return sub;
}

// ------------------------------------------------------------------ add-ons

export async function purchaseAddon(orgId, { code, quantity = 1, provider }, actor, opts = {}) {
  const addon = await db('addons').where({ code, is_active: true }).first();
  if (!addon) throw notFound('Add-on not found');
  const sub = await currentSubscription(orgId);
  const plan = sub && await getPlanById(sub.plan_id);
  if (!sub || plan.is_free || !['active', 'trialing'].includes(sub.status)) throw badRequest('Add-ons require an active paid plan.');
  const unit = fromJson(addon.prices, {})[sub.currency];
  if (!unit) throw badRequest(`Add-on not available in ${sub.currency}`);
  let amount = unit * quantity;
  if (addon.kind === 'recurring' && sub.current_period_end && sub.status === 'active') { // prorate to period end
    const left = new Date(sub.current_period_end) - clock.now(); const len = new Date(sub.current_period_end) - new Date(sub.current_period_start);
    amount = Math.round(amount * (sub.interval === 'year' ? 10 : 1) * Math.max(0, left) / Math.max(1, len));
  }
  const inv = await createInvoice({ orgId, subscriptionId: sub.id, currency: sub.currency, lines: [{ description: `${addon.name} × ${quantity}`, amount }], subtotal: amount, total: amount, action: { type: 'addon', code, quantity } });
  if (amount === 0) { await settleInvoice(inv.id, { provider: 'none', providerPaymentId: `zero-${inv.id}`, amount: 0, currency: inv.currency, eventId: `zero-${inv.id}` }); return { applied: true, invoice_id: inv.id }; }
  return { applied: false, invoice_id: inv.id, checkout: await checkoutForInvoice(inv.id, provider, actor, opts.returnUrl) };
}

// ------------------------------------------------------------------ cancellation

export async function cancelSubscription(orgId, actor, { immediate = false } = {}) {
  const sub = await currentSubscription(orgId);
  const plan = sub && await getPlanById(sub.plan_id);
  if (!sub || plan.is_free) throw badRequest('There is no paid subscription to cancel.');
  if (plan.is_internal) throw forbidden('Internal subscriptions are managed by the platform.');
  if (sub.status === 'trialing' || immediate) {
    await db.transaction(async (trx) => {
      await trx('subscriptions').where({ id: sub.id }).update({ status: 'cancelled', cancelled_at: now() });
      await revertToFree(orgId, 'cancelled', trx);
      await setLifecycle(orgId, 'cancelled', {}, trx);
    });
  } else {
    await db('subscriptions').where({ id: sub.id }).update({ cancel_at_period_end: true, cancelled_at: now(), updated_at: now() });
  }
  await audit({ orgId, actorId: actor.id, action: 'billing.cancelled', targetType: 'subscription', targetId: sub.id, meta: { immediate } });
  await notifyOrgAdmins(orgId, 'subscription_cancelled', { title: 'Your subscription has been cancelled', body: sub.status === 'trialing' || immediate ? 'Your workspace is now on the Free plan. Your data has been kept.' : `Your plan stays active until ${sub.current_period_end?.slice(0, 10)}. After that your workspace moves to the Free plan; your data is kept.`, action_url: '/app#/billing', action_label: 'Reactivate' });
}

export async function resumeSubscription(orgId) {
  const sub = await currentSubscription(orgId);
  if (!sub?.cancel_at_period_end) throw badRequest('Subscription is not scheduled for cancellation.');
  await db('subscriptions').where({ id: sub.id }).update({ cancel_at_period_end: false, cancelled_at: null, scheduled_plan_id: null, updated_at: now() });
}

// ------------------------------------------------------------------ settlement (webhooks)

/**
 * Apply a confirmed payment. Idempotent at three levels:
 *  1. provider event id is recorded once (payment_events unique)
 *  2. provider payment id is recorded once (payments unique)
 *  3. an invoice is only applied while it is `open`
 * Everything runs in one transaction so a retry can never half-apply.
 */
export async function settleInvoice(invoiceId, { provider, providerPaymentId, amount, currency, eventId, raw }) {
  const result = await db.transaction(async (trx) => {
    if (eventId) {
      if (await trx('payment_events').where({ provider, event_id: eventId }).first()) return { status: 'duplicate_event' };
      await trx('payment_events').insert({ id: uuid(), provider, event_id: eventId, payload: toJson(raw || null), result: 'processing', created_at: now() });
    }
    if (await trx('payments').where({ provider, provider_payment_id: providerPaymentId }).first()) return { status: 'duplicate_payment' };
    const inv = await trx('invoices').where({ id: invoiceId }).first();
    if (!inv) return { status: 'unknown_invoice' };
    if (inv.status !== 'open') return { status: 'invoice_not_open' };
    if (currency !== inv.currency || amount < inv.total) return { status: 'amount_mismatch' };

    const paymentId = uuid();
    await trx('payments').insert({ id: paymentId, org_id: inv.org_id, invoice_id: inv.id, provider, provider_payment_id: providerPaymentId,
      amount, currency, amount_usd: await toUsd(amount, currency, trx), status: 'succeeded', created_at: now() });
    await trx('invoices').where({ id: inv.id }).update({ status: 'paid', paid_at: now(), updated_at: now() });
    const applied = await applyInvoiceAction(trx, inv, provider);
    if (amount > 0) await recordCommission(trx, { orgId: inv.org_id, paymentId, amountUsd: await toUsd(amount, currency, trx) });
    if (eventId) await trx('payment_events').where({ provider, event_id: eventId }).update({ result: 'applied' });
    return { status: 'applied', payment_id: paymentId, org_id: inv.org_id, invoice: inv, applied };
  });
  if (result.status === 'applied' && result.invoice.total > 0) {
    const inv = result.invoice;
    await notifyOrgAdmins(inv.org_id, 'payment_confirmation', { title: `Payment received — ${inv.number}`, body: `We received your payment of ${fmt(inv.total, inv.currency)}. Your invoice ${inv.number} is available in Billing.`, action_url: '/app#/billing', action_label: 'View invoice' });
  }
  return result;
}

async function applyInvoiceAction(trx, inv, provider) {
  const action = fromJson(inv.action, {});
  const org = await trx('organizations').where({ id: inv.org_id }).first();
  if (action.type === 'subscribe') {
    const plan = await getPlanById(action.plan_id, trx);
    const prev = await currentSubscription(inv.org_id, trx);
    const prevPlan = prev && await getPlanById(prev.plan_id, trx);
    const reason = prev?.status === 'trialing' ? 'converted' : prevPlan && !prevPlan.is_free ? 'upgraded' : 'activated';
    const sub = await switchPlanNow(trx, inv.org_id, plan, { interval: action.interval, currency: action.currency, quantity: action.quantity, reason,
      extra: { provider, coupon_id: action.coupon_id, coupon_months_left: null } });
    if (action.coupon_id) {
      const c = await trx('coupons').where({ id: action.coupon_id }).first();
      await trx('coupons').where({ id: c.id }).update({ redeemed_count: c.redeemed_count + 1 });
      await trx('subscriptions').where({ id: sub.id }).update({ coupon_months_left: c.duration === 'repeating' ? (c.duration_months || 1) - 1 : c.duration === 'forever' ? null : 0 });
    }
    await trx('invoices').where({ id: inv.id }).update({ subscription_id: sub.id });
    await setLifecycle(inv.org_id, 'subscription_active', { plan: plan.code }, trx);
    return { subscription_id: sub.id, plan: plan.code };
  }
  if (action.type === 'renew') {
    const sub = await trx('subscriptions').where({ id: action.subscription_id }).first();
    if (!sub || !sub.is_current) return { skipped: 'subscription_replaced' };
    const before = await subscriptionMrrUsd(sub, trx);
    // Late payments during grace keep the original anchor (service was provided); suspended accounts restart today.
    const start = sub.status === 'suspended' || !sub.current_period_end ? clock.now() : new Date(sub.current_period_end);
    let monthsLeft = sub.coupon_months_left;
    if (monthsLeft !== null && monthsLeft > 0) monthsLeft -= 1;
    await trx('subscriptions').where({ id: sub.id }).update({ status: 'active', grace_ends_at: null, current_period_start: start.toISOString(),
      current_period_end: addInterval(start, sub.interval).toISOString(), coupon_months_left: monthsLeft, updated_at: now() });
    const after = await subscriptionMrrUsd({ ...sub, status: 'active' }, trx);
    await recordEvent(trx, inv.org_id, sub.id, sub.status === 'suspended' ? 'reactivated' : 'renewed', (await getPlanById(sub.plan_id, trx)).code, before, after);
    await setLifecycle(inv.org_id, 'subscription_active', {}, trx);
    return { renewed: sub.id };
  }
  if (action.type === 'addon') {
    const sub = await currentSubscription(inv.org_id, trx);
    const addon = await trx('addons').where({ code: action.code }).first();
    const list = fromJson(sub.addons, []);
    if (addon.kind === 'one_time') list.push({ code: action.code, quantity: action.quantity, period: period() });
    else {
      const ex = list.find((a) => a.code === action.code && !a.period);
      if (ex) ex.quantity += action.quantity; else list.push({ code: action.code, quantity: action.quantity });
    }
    const before = await subscriptionMrrUsd(sub, trx);
    await trx('subscriptions').where({ id: sub.id }).update({ addons: toJson(list), updated_at: now() });
    if (addon.kind === 'recurring') await recordEvent(trx, inv.org_id, sub.id, 'expansion', addon.code, before, await subscriptionMrrUsd({ ...sub, addons: toJson(list) }, trx));
    return { addon: action.code };
  }
  if (action.type === 'manual') return { manual: true }; // enterprise contract invoice
  void org;
  return { noop: true };
}

export async function recordFailedPayment({ invoiceId, provider, providerPaymentId, amount, currency, reason, eventId, raw }) {
  return db.transaction(async (trx) => {
    if (eventId) {
      if (await trx('payment_events').where({ provider, event_id: eventId }).first()) return { status: 'duplicate_event' };
      await trx('payment_events').insert({ id: uuid(), provider, event_id: eventId, payload: toJson(raw || null), result: 'failed', created_at: now() });
    }
    const inv = await trx('invoices').where({ id: invoiceId }).first();
    if (!inv) return { status: 'unknown_invoice' };
    if (!await trx('payments').where({ provider, provider_payment_id: providerPaymentId }).first()) {
      await trx('payments').insert({ id: uuid(), org_id: inv.org_id, invoice_id: inv.id, provider, provider_payment_id: providerPaymentId, amount: amount || inv.total,
        currency: currency || inv.currency, amount_usd: 0, status: 'failed', failure_reason: reason || 'Payment declined', created_at: now() });
    }
    return { status: 'recorded', inv };
  }).then(async (r) => {
    if (r.inv) await notifyOrgAdmins(r.inv.org_id, 'payment_failed', { title: 'Payment failed', body: `We could not process the payment for invoice ${r.inv.number}${reason ? ` (${reason})` : ''}. Please try again or use another payment method.`, action_url: '/app#/billing', action_label: 'Retry payment' });
    return { status: r.status };
  });
}

export async function refundPayment(paymentId, amount, actor) {
  const p = await db('payments').where({ id: paymentId }).first();
  if (!p || !['succeeded', 'partially_refunded'].includes(p.status)) throw badRequest('Payment cannot be refunded');
  amount = Math.min(amount || p.amount - p.refunded_amount, p.amount - p.refunded_amount);
  const adapter = getAdapter(p.provider, p.currency, { allowDisabled: true });
  if (adapter?.refund) await adapter.refund(p, amount);
  const refunded = p.refunded_amount + amount;
  await db.transaction(async (trx) => {
    await trx('payments').where({ id: p.id }).update({ refunded_amount: refunded, status: refunded >= p.amount ? 'refunded' : 'partially_refunded', updated_at: now() });
    await reverseCommission(trx, p.id);
  });
  await audit({ orgId: p.org_id, actorId: actor.id, actorType: 'platform', action: 'payment.refunded', targetType: 'payment', targetId: p.id, meta: { amount } });
}

// ------------------------------------------------------------------ platform admin assignment

/**
 * Platform-side plan assignment (enterprise contracts, internal subscriptions, comps).
 * Internal plans may only be assigned by a super admin and mark the org as internal
 * so it is excluded from all commercial revenue reporting.
 */
export async function adminAssignPlan(orgId, { plan_code, interval = 'month', currency = 'USD', quantity = 1, custom_limits, custom_features, custom_amount, contract_ref, period_days }, actor) {
  const plan = await getPlanByCode(plan_code);
  if (!plan) throw notFound('Plan not found');
  if (plan.is_internal && actor.platform_role !== 'super_admin') throw forbidden('Only a Platform Super Admin can assign internal subscriptions.');
  const sub = await db.transaction(async (trx) => {
    const s = await switchPlanNow(trx, orgId, plan, { interval, currency, quantity, reason: 'admin_assigned', unitAmount: custom_amount ?? undefined,
      extra: { custom_limits: custom_limits ? toJson(custom_limits) : null, custom_features: custom_features ? toJson(custom_features) : null,
        custom_amount: custom_amount ?? null, contract_ref: contract_ref || null, provider: 'manual',
        ...(period_days ? { current_period_end: addDays(clock.now(), period_days).toISOString() } : {}) } });
    await trx('organizations').where({ id: orgId }).update({ is_internal: plan.is_internal, updated_at: now() });
    await setLifecycle(orgId, 'subscription_active', { plan: plan.code, by: 'platform' }, trx);
    return s;
  });
  await audit({ orgId, actorId: actor.id, actorType: 'platform', action: 'admin.plan_assigned', targetType: 'subscription', targetId: sub.id, meta: { plan: plan_code, custom_limits, custom_amount } });
  return sub;
}

export async function issueManualInvoice(orgId, { description, amount, currency, due_days = 14 }, actor) {
  const inv = await createInvoice({ orgId, currency, lines: [{ description, amount }], subtotal: amount, total: amount, action: { type: 'manual' }, dueDays: due_days });
  await audit({ orgId, actorId: actor.id, actorType: 'platform', action: 'admin.invoice_issued', targetType: 'invoice', targetId: inv.id });
  await notifyOrgAdmins(orgId, 'invoice_delivery', { title: `New invoice ${inv.number}`, body: `An invoice for ${fmt(amount, currency)} is ready.`, action_url: '/app#/billing', action_label: 'Pay invoice' });
  return inv;
}

/** Record an offline payment (bank transfer) — goes through the same idempotent settlement path. */
export async function markInvoicePaidManually(invoiceId, reference, actor) {
  const inv = await db('invoices').where({ id: invoiceId }).first();
  if (!inv) throw notFound();
  const r = await settleInvoice(invoiceId, { provider: 'manual', providerPaymentId: reference || `manual-${invoiceId}`, amount: inv.total, currency: inv.currency, eventId: `manual-${invoiceId}` });
  await audit({ orgId: inv.org_id, actorId: actor.id, actorType: 'platform', action: 'admin.invoice_marked_paid', targetType: 'invoice', targetId: invoiceId, meta: { reference } });
  return r;
}

export const fmt = (minor, cur) => `${cur} ${(minor / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export { DAY };
