import { db, fromJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { addDays, clock, DAY } from '../lib/clock.js';
import { getSetting } from '../lib/settings.js';
import { setLifecycle } from './orgs.js';
import { notifyOrgAdmins } from './notifications.js';
import { createInvoice, getPlanById, revertToFree, subscriptionAmount, planPrice, fmt, subscriptionMrrUsd } from './billing.js';
import { getEntitlements } from './entitlements.js';
import { purgeOrganization } from './dataexport.js';

/**
 * Scheduled lifecycle automation. Safe to run repeatedly (every job is idempotent and
 * every reminder is de-duplicated), so it can run on any number of worker instances.
 */
export async function runLifecycleJobs() {
  const report = {};
  report.trials = await processTrials();
  report.renewals = await processRenewals();
  report.dunning = await processDunning();
  report.onboarding = await onboardingReminders();
  report.retention = await enforceRetention();
  report.deletions = await processDeletions();
  return report;
}

const iso = (d) => new Date(d).toISOString();

async function processTrials() {
  let reminded = 0; let expired = 0;
  const trials = await db('subscriptions').where({ is_current: true, status: 'trialing' });
  for (const s of trials) {
    const ends = new Date(s.trial_ends_at);
    if (ends <= clock.now()) {
      await db.transaction(async (trx) => {
        await trx('subscriptions').where({ id: s.id }).update({ status: 'expired', updated_at: now() });
        await revertToFree(s.org_id, 'trial_expired', trx);
        await setLifecycle(s.org_id, 'expired', { reason: 'trial_ended' }, trx);
      });
      await notifyOrgAdmins(s.org_id, 'trial_expired', { title: 'Your free trial has ended', body: 'Your workspace has moved to the Free plan. All your data is kept — choose a plan to restore your features.', action_url: '/app#/billing', action_label: 'Choose a plan' }, `trial_expired:${s.id}`);
      expired++;
    } else {
      for (const days of [3, 1]) {
        if (ends - clock.now() <= days * DAY) {
          if (await notifyOrgAdmins(s.org_id, 'trial_expiry_reminder', { title: `Your trial ends in ${days} day${days > 1 ? 's' : ''}`, body: `Your trial ends on ${s.trial_ends_at.slice(0, 10)}. Add a plan to keep your features without interruption.`, action_url: '/app#/billing', action_label: 'Upgrade now' }, `trial_reminder:${s.id}:${days}`)) reminded++;
          break;
        }
      }
    }
  }
  return { reminded, expired };
}

async function processRenewals() {
  let invoiced = 0; let cancelled = 0; let downgraded = 0;
  const due = await db('subscriptions').where({ is_current: true, status: 'active' }).whereNotNull('current_period_end')
    .whereNot('interval', 'lifetime').where('current_period_end', '<=', clock.iso());
  for (const s of due) {
    const plan = await getPlanById(s.plan_id);
    if (plan.is_free) continue;
    if (plan.is_internal) continue; // internal subscriptions never bill
    if (s.cancel_at_period_end) {
      await db.transaction(async (trx) => {
        await trx('subscriptions').where({ id: s.id }).update({ status: 'cancelled', updated_at: now() });
        await revertToFree(s.org_id, 'cancelled', trx);
        await setLifecycle(s.org_id, 'cancelled', {}, trx);
      });
      cancelled++; continue;
    }
    let sub = s;
    if (s.scheduled_plan_id) { // apply scheduled downgrade at renewal — existing data is preserved
      const target = await getPlanById(s.scheduled_plan_id);
      if (target.is_free) { await db.transaction((trx) => revertToFree(s.org_id, 'downgraded', trx)); downgraded++; continue; }
      const interval = s.scheduled_interval || s.interval;
      const price = await planPrice(target.id, s.currency, interval);
      const before = await subscriptionMrrUsd(s);
      await db('subscriptions').where({ id: s.id }).update({ plan_id: target.id, interval, unit_amount: price?.amount ?? s.unit_amount, scheduled_plan_id: null, scheduled_interval: null });
      sub = await db('subscriptions').where({ id: s.id }).first();
      await db('subscription_events').insert({ id: uuid(), org_id: s.org_id, subscription_id: s.id, type: 'downgraded', plan_code: target.code, mrr_before_usd: before, mrr_after_usd: await subscriptionMrrUsd(sub), occurred_at: now(), created_at: now() });
      downgraded++;
    }
    const open = await db('invoices').where({ subscription_id: sub.id, status: 'open' }).whereRaw("action like '%\"renew\"%'").first();
    if (open) continue;
    const subPlan = await getPlanById(sub.plan_id);
    const amount = await subscriptionAmount(sub, subPlan);
    let discount = 0;
    if (sub.coupon_id && (sub.coupon_months_left === null || sub.coupon_months_left > 0)) {
      const c = await db('coupons').where({ id: sub.coupon_id }).first();
      if (c && c.duration !== 'once') discount = Math.min(amount, c.percent_off ? Math.round(amount * c.percent_off / 100) : c.amount_off || 0);
    }
    const inv = await createInvoice({ orgId: sub.org_id, subscriptionId: sub.id, currency: sub.currency, lines: [{ description: `${subPlan.name} renewal (${sub.current_period_end.slice(0, 10)} → next ${sub.interval})`, amount }, ...(discount ? [{ description: 'Discount', amount: -discount }] : [])],
      subtotal: amount, discount, total: amount - discount, action: { type: 'renew', subscription_id: sub.id } });
    await db('subscriptions').where({ id: sub.id }).update({ status: 'past_due', updated_at: now() });
    await setLifecycle(sub.org_id, 'payment_overdue', { invoice: inv.number });
    await notifyOrgAdmins(sub.org_id, 'subscription_renewal', { title: `Renewal invoice ${inv.number}`, body: `Your ${subPlan.name} subscription renews today. Amount due: ${fmt(inv.total, inv.currency)}.`, action_url: '/app#/billing', action_label: 'Pay now' }, `renewal:${inv.id}`);
    invoiced++;
  }
  return { invoiced, cancelled, downgraded };
}

async function processDunning() {
  const graceDays = await getSetting('grace_period_days');
  const suspendDays = await getSetting('suspension_days');
  const reminderDays = await getSetting('payment_reminder_days');
  let grace = 0; let suspended = 0; let expired = 0; let reminders = 0;

  for (const s of await db('subscriptions').where({ is_current: true, status: 'past_due' })) {
    const graceEnd = addDays(s.current_period_end, graceDays);
    await db('subscriptions').where({ id: s.id }).update({ status: 'grace', grace_ends_at: iso(graceEnd) });
    await setLifecycle(s.org_id, 'grace_period', {});
    grace++;
  }
  for (const s of await db('subscriptions').where({ is_current: true, status: 'grace' })) {
    const inv = await db('invoices').where({ subscription_id: s.id, status: 'open' }).orderBy('created_at', 'desc').first();
    const daysOverdue = Math.floor((clock.now() - new Date(s.current_period_end)) / DAY);
    for (const d of reminderDays) {
      if (daysOverdue >= d && inv && await notifyOrgAdmins(s.org_id, 'payment_reminder', { title: `Payment reminder — ${inv.number}`, body: `Invoice ${inv.number} for ${fmt(inv.total, inv.currency)} is ${daysOverdue} day(s) overdue. Your workspace will be suspended on ${s.grace_ends_at.slice(0, 10)} if it remains unpaid.`, action_url: '/app#/billing', action_label: 'Pay invoice' }, `reminder:${inv.id}:${d}`)) {
        reminders++; await db('invoices').where({ id: inv.id }).update({ reminders_sent: inv.reminders_sent + 1 });
      }
    }
    const left = new Date(s.grace_ends_at) - clock.now();
    if (left <= 2 * DAY && left > 0) await notifyOrgAdmins(s.org_id, 'suspension_warning', { title: 'Your account will be suspended soon', body: `Payment is still outstanding. Your workspace will be suspended on ${s.grace_ends_at.slice(0, 10)}.`, action_url: '/app#/billing', action_label: 'Pay now' }, `suspension_warning:${s.id}:${s.grace_ends_at}`);
    if (left <= 0) {
      await db('subscriptions').where({ id: s.id }).update({ status: 'suspended' });
      await setLifecycle(s.org_id, 'suspended', { reason: 'non_payment' });
      await notifyOrgAdmins(s.org_id, 'account_suspended', { title: 'Your workspace has been suspended', body: 'Live chat is paused because payment is outstanding. Pay the open invoice to restore service immediately. Your data is safe.', action_url: '/app#/billing', action_label: 'Restore service' }, `suspended:${s.id}:${s.grace_ends_at}`);
      suspended++;
    }
  }
  for (const s of await db('subscriptions').where({ is_current: true, status: 'suspended' })) {
    if (addDays(s.grace_ends_at || s.current_period_end, suspendDays) <= clock.now()) {
      await db.transaction(async (trx) => {
        await trx('subscriptions').where({ id: s.id }).update({ status: 'expired' });
        await trx('invoices').where({ subscription_id: s.id, status: 'open' }).update({ status: 'uncollectible' });
        await revertToFree(s.org_id, 'expired', trx);
        await setLifecycle(s.org_id, 'expired', { reason: 'unpaid' }, trx);
      });
      expired++;
    }
  }
  return { grace, suspended, expired, reminders };
}

async function onboardingReminders() {
  let sent = 0;
  const cutoff = addDays(clock.now(), -1).toISOString();
  const orgs = await db('organizations').whereIn('lifecycle_status', ['onboarding', 'email_verification_pending', 'trial_active']).where('created_at', '<=', cutoff).whereNull('deleted_at');
  for (const o of orgs) {
    const sites = await db('websites').where({ org_id: o.id });
    if (!sites.length) {
      if (await notifyOrgAdmins(o.id, 'onboarding_reminder', { title: 'Finish setting up your live chat', body: 'You are a few steps away from talking to your website visitors. Add your website to get your installation code.', action_url: '/app#/onboarding', action_label: 'Continue setup' }, `onboarding_reminder:${o.id}`)) sent++;
    } else if (!sites.some((w) => w.installed_at)) {
      if (await notifyOrgAdmins(o.id, 'installation_reminder', { title: 'Your chat widget is not installed yet', body: `We have not detected the widget on ${sites[0].url || sites[0].name}. Copy the snippet or send instructions to your developer.`, action_url: '/app#/websites', action_label: 'Get the code' }, `install_reminder:${o.id}`)) sent++;
    }
  }
  return { sent };
}

/** Deletes chat history older than the plan's retention period. */
async function enforceRetention() {
  let deleted = 0;
  const orgs = await db('organizations').whereNull('deleted_at').select('id');
  for (const o of orgs) {
    const ent = await getEntitlements(o.id);
    const days = ent.limits.history_retention_days;
    if (days === null || days === undefined) continue;
    const cutoff = addDays(clock.now(), -days).toISOString();
    const old = db('conversations').where({ org_id: o.id }).where('last_message_at', '<', cutoff).whereNot('status', 'open').select('id');
    deleted += await db('conversations').whereIn('id', old).delete();
  }
  return { conversations_deleted: deleted };
}

async function processDeletions() {
  let purged = 0;
  for (const o of await db('organizations').where({ lifecycle_status: 'scheduled_for_deletion' }).where('scheduled_deletion_at', '<=', clock.iso())) {
    await purgeOrganization(o.id); purged++;
  }
  return { purged };
}

void fromJson;
