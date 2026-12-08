import { db, toJson, fromJson, now } from '../db/index.js';

/**
 * Platform-wide configuration, editable by the Platform Super Admin.
 * Defaults live here; overrides live in the `settings` table.
 */
export const DEFAULT_SETTINGS = {
  platform_name: 'Applantics LiveChat',
  default_trial_plan: 'professional',
  default_free_plan: 'free',
  grace_period_days: 7,
  suspension_days: 30,             // days suspended before expiring to the free plan
  payment_reminder_days: [1, 3, 6],
  deletion_retention_days: 30,     // data kept after a deletion request (export window)
  usage_warning_thresholds: [75, 90, 100],
  currencies: ['USD', 'LKR'],
  fx_to_usd: { USD: 1, LKR: 0.0033 }, // reporting conversion rates, update regularly
  affiliate: { enabled: true, default_percent: 20, recurring: true, recurring_months: 12, hold_days: 30, min_payout_usd: 5000, cookie_days: 60 },
  max_attachment_mb: 10,
  visitor_message_rate_per_minute: 20,
  signup_enabled: true,
};

const cache = new Map();
export async function getSetting(key, trx = db) {
  if (cache.has(key)) return cache.get(key);
  const row = await trx('settings').where({ key }).first();
  const v = row ? fromJson(row.value) : DEFAULT_SETTINGS[key];
  cache.set(key, v);
  return v;
}
export async function setSetting(key, value) {
  const existing = await db('settings').where({ key }).first();
  if (existing) await db('settings').where({ key }).update({ value: toJson(value), updated_at: now() });
  else await db('settings').insert({ key, value: toJson(value), updated_at: now() });
  cache.set(key, value);
}
export async function allSettings() {
  const out = { ...DEFAULT_SETTINGS };
  for (const r of await db('settings')) out[r.key] = fromJson(r.value);
  return out;
}
export const clearSettingsCache = () => cache.clear();

export async function toUsd(amount, currency, trx = db) {
  const fx = await getSetting('fx_to_usd', trx);
  const rate = fx?.[currency] ?? (currency === 'USD' ? 1 : 0);
  return Math.round(amount * rate);
}
