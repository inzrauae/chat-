import { db, fromJson, toJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { period } from '../lib/clock.js';
import { limitReached, featureUnavailable, accountRestricted } from '../lib/errors.js';
import { getSetting } from '../lib/settings.js';
import { LIMITS, METRIC_LIMIT } from './catalog.js';
import { notifyOrgAdmins } from './notifications.js';

export const RESTRICTED_SUB_STATUSES = ['suspended', 'expired'];
export const RESTRICTED_ORG_STATUSES = ['suspended', 'scheduled_for_deletion', 'deleted'];

export function parsePlan(p) {
  if (!p) return p;
  return { ...p, features: fromJson(p.features, []), limits: fromJson(p.limits, {}), highlights: fromJson(p.highlights, []),
    is_public: !!p.is_public, is_active: !!p.is_active, is_internal: !!p.is_internal, is_free: !!p.is_free, contact_sales: !!p.contact_sales };
}

export async function currentSubscription(orgId, trx = db) {
  return trx('subscriptions').where({ org_id: orgId, is_current: true }).orderBy('created_at', 'desc').first();
}

/** min() where null means unlimited. */
const minLimit = (a, b) => (a === null || a === undefined ? b : b === null || b === undefined ? a : Math.min(a, b));

/**
 * Resolve the effective entitlements of an organisation:
 * plan limits/features + enterprise overrides + add-ons + agency caps + account status.
 */
export async function getEntitlements(orgId, trx = db) {
  const org = await trx('organizations').where({ id: orgId }).first();
  if (!org) throw new Error('organization not found');
  let sub = await currentSubscription(orgId, trx);

  // Agency client workspaces without their own subscription inherit the agency's plan, capped by client_limits.
  if (org.parent_org_id && !sub) {
    const parent = await getEntitlements(org.parent_org_id, trx);
    const caps = fromJson(org.client_limits, {});
    const limits = { ...parent.limits, max_client_workspaces: 0 };
    for (const [k, v] of Object.entries(caps)) limits[k] = minLimit(limits[k], v);
    const features = new Set(parent.features); features.delete('agency');
    return { ...parent, org, limits, features, inheritedFrom: org.parent_org_id,
      restricted: parent.restricted || RESTRICTED_ORG_STATUSES.includes(org.lifecycle_status) };
  }

  let plan = sub ? parsePlan(await trx('plans').where({ id: sub.plan_id }).first()) : null;
  if (!plan) plan = parsePlan(await trx('plans').where({ code: await getSetting('default_free_plan', trx) }).first());
  const features = new Set([...(plan?.features || []), ...fromJson(sub?.custom_features, [])]);
  const limits = { ...(plan?.limits || {}) };

  if (plan?.pricing_model === 'per_agent' && sub) limits.max_agents = sub.quantity;
  for (const [k, v] of Object.entries(fromJson(sub?.custom_limits, {}))) limits[k] = v;

  // Add-ons
  const addonRows = fromJson(sub?.addons, []);
  if (addonRows.length) {
    const defs = await trx('addons').whereIn('code', addonRows.map((a) => a.code));
    const cur = period();
    for (const a of addonRows) {
      if (a.period && a.period !== cur) continue; // one-time credits apply to their month only
      const def = defs.find((d) => d.code === a.code);
      for (const [k, inc] of Object.entries(fromJson(def?.limit_increments, {}))) {
        if (limits[k] !== null && limits[k] !== undefined) limits[k] += inc * (a.quantity || 1);
      }
    }
  }

  const restricted = RESTRICTED_ORG_STATUSES.includes(org.lifecycle_status) || (sub && RESTRICTED_SUB_STATUSES.includes(sub.status));
  return { org, subscription: sub || null, plan, features, limits, restricted: !!restricted };
}

export function hasFeature(ent, feature) { return ent.features.has(feature); }

export async function assertFeature(orgId, feature, ent) {
  ent ||= await getEntitlements(orgId);
  if (!ent.features.has(feature)) throw featureUnavailable(feature);
  return ent;
}

export async function assertActive(orgId, ent) {
  ent ||= await getEntitlements(orgId);
  if (ent.restricted) throw accountRestricted(ent.subscription?.status || ent.org.lifecycle_status);
  return ent;
}

/** Count-based limits: call before creating a resource. */
export async function assertCanAdd(orgId, limitKey, currentCount, adding = 1, ent) {
  ent ||= await getEntitlements(orgId);
  if (ent.restricted) throw accountRestricted(ent.subscription?.status || ent.org.lifecycle_status);
  const limit = ent.limits[limitKey];
  if (limit === null || limit === undefined) return ent; // unlimited
  if (currentCount + adding > limit) throw limitReached(limitKey, limit, currentCount);
  await maybeWarn(orgId, limitKey, currentCount + adding, limit, 'count');
  return ent;
}

// ------------------------------------------------------------------ usage meters

export async function getUsage(orgId, metric, per) {
  const p = metric === 'storage_bytes' ? 'total' : (per || period());
  const row = await db('usage_counters').where({ org_id: orgId, metric, period: p }).first();
  return Number(row?.value || 0);
}

async function addUsage(orgId, metric, amount, trx = db) {
  const p = metric === 'storage_bytes' ? 'total' : period();
  const updated = await trx('usage_counters').where({ org_id: orgId, metric, period: p }).update({ value: trx.raw('?? + ?', ['value', amount]), updated_at: now() });
  if (!updated) {
    try {
      await trx('usage_counters').insert({ id: uuid(), org_id: orgId, metric, period: p, value: amount, created_at: now() });
    } catch { // concurrent insert won the race
      await trx('usage_counters').where({ org_id: orgId, metric, period: p }).update({ value: trx.raw('?? + ?', ['value', amount]) });
    }
  }
  return getUsage(orgId, metric, p);
}

/**
 * Metered usage: checks quota, then records consumption.
 * Throws 402 when the quota is exhausted (unless `soft`, which only records + warns).
 */
export async function consume(orgId, metric, amount = 1, { soft = false, ent } = {}) {
  const limitKey = METRIC_LIMIT[metric];
  ent ||= await getEntitlements(orgId);
  let limit = limitKey ? ent.limits[limitKey] : null;
  if (limit !== null && limit !== undefined && LIMITS[limitKey]?.scale) limit *= LIMITS[limitKey].scale;
  if (!soft && limit !== null && limit !== undefined) {
    const used = await getUsage(orgId, metric);
    if (used + amount > limit) {
      await maybeWarn(orgId, limitKey, used, limit, metric);
      throw limitReached(limitKey, ent.limits[limitKey], used);
    }
  }
  const value = await addUsage(orgId, metric, amount);
  if (limit !== null && limit !== undefined) await maybeWarn(orgId, limitKey, value, limit, metric);
  return value;
}

export async function release(orgId, metric, amount) { return addUsage(orgId, metric, -amount); }

/** Sends a single warning per threshold per period (75/90/100% by default, configurable). */
export async function maybeWarn(orgId, limitKey, used, limit, kind) {
  if (!limit) return;
  const pct = (used / limit) * 100;
  const thresholds = await getSetting('usage_warning_thresholds');
  const p = kind === 'count' || kind === 'storage_bytes' ? 'total' : period();
  for (const th of thresholds) {
    if (pct < th) continue;
    try {
      await db('usage_alerts').insert({ id: uuid(), org_id: orgId, metric: limitKey, period: p, threshold: th, created_at: now() });
    } catch { continue; } // already warned
    const label = LIMITS[limitKey]?.label || limitKey;
    await notifyOrgAdmins(orgId, th >= 100 ? 'usage_limit_reached' : (limitKey === 'storage_mb' ? 'storage_limit_warning' : 'usage_limit_warning'), {
      title: th >= 100 ? `${label}: limit reached` : `${label}: ${th}% used`,
      body: `Your workspace has used ${Math.round(pct)}% of its "${label}" allowance. Upgrade your plan to avoid interruptions.`,
      action_url: '/app#/billing', action_label: 'Upgrade plan', metric: limitKey, threshold: th,
    }, `usage:${orgId}:${limitKey}:${p}:${th}`);
  }
}

/** Reset count-based alerts when usage falls (so a later rise warns again). */
export async function clearCountAlerts(orgId, limitKey) {
  await db('usage_alerts').where({ org_id: orgId, metric: limitKey, period: 'total' }).delete();
}

export function serializeEntitlements(ent) {
  return {
    plan: ent.plan ? { code: ent.plan.code, name: ent.plan.name, is_internal: ent.plan.is_internal } : null,
    subscription: ent.subscription ? {
      id: ent.subscription.id, status: ent.subscription.status, interval: ent.subscription.interval, currency: ent.subscription.currency,
      quantity: ent.subscription.quantity, trial_ends_at: ent.subscription.trial_ends_at, current_period_end: ent.subscription.current_period_end,
      cancel_at_period_end: !!ent.subscription.cancel_at_period_end, scheduled_plan_id: ent.subscription.scheduled_plan_id,
      addons: fromJson(ent.subscription.addons, []),
    } : null,
    features: [...ent.features], limits: ent.limits, restricted: ent.restricted, inherited_from: ent.inheritedFrom || null,
  };
}
export { toJson };
