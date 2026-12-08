import { db, now, toJson } from '../db/index.js';
import { addDays, clock } from '../lib/clock.js';
import { getSetting } from '../lib/settings.js';
import { setLifecycle } from './orgs.js';
import { audit } from '../lib/audit.js';
import { notifyOrgAdmins } from './notifications.js';

/** Tables holding tenant data, exported and purged per organisation. */
export const TENANT_TABLES = ['businesses', 'websites', 'departments', 'memberships', 'contacts', 'visitors', 'conversations', 'messages', 'campaigns',
  'automations', 'integrations', 'canned_responses', 'knowledge_articles', 'webhooks', 'custom_domains', 'invoices', 'payments', 'subscriptions', 'support_tickets', 'usage_counters'];

const REDACT = { visitors: ['token_hash'], webhooks: ['secret'] };

/** Full machine-readable export of everything an organisation owns (GDPR-style portability). */
export async function exportOrganization(orgId) {
  const org = await db('organizations').where({ id: orgId }).first();
  const out = { exported_at: now(), organization: org };
  for (const t of TENANT_TABLES) {
    const rows = await db(t).where({ org_id: orgId });
    out[t] = rows.map((r) => { const c = { ...r }; for (const k of REDACT[t] || []) delete c[k]; return c; });
  }
  out.team = await db('memberships as m').join('users as u', 'u.id', 'm.user_id').where('m.org_id', orgId).select('u.name', 'u.email', 'm.role');
  return out;
}

export async function requestDeletion(orgId, actor) {
  const days = await getSetting('deletion_retention_days');
  const at = addDays(clock.now(), days).toISOString();
  await db('organizations').where({ id: orgId }).update({ scheduled_deletion_at: at });
  await setLifecycle(orgId, 'scheduled_for_deletion', { by: actor.id });
  await db('subscriptions').where({ org_id: orgId, is_current: true }).update({ cancel_at_period_end: true });
  await audit({ orgId, actorId: actor.id, action: 'organization.deletion_requested', meta: { scheduled_for: at } });
  await notifyOrgAdmins(orgId, 'deletion_scheduled', { title: 'Workspace scheduled for deletion', body: `Your workspace and all its data will be permanently deleted on ${at.slice(0, 10)}. Export your data before then, or cancel the deletion from Settings.`, action_url: '/app#/settings', action_label: 'Export data' });
  return at;
}

export async function cancelDeletion(orgId, actor) {
  await db('organizations').where({ id: orgId }).update({ scheduled_deletion_at: null });
  await setLifecycle(orgId, 'subscription_active', { reason: 'deletion_cancelled' });
  await audit({ orgId, actorId: actor.id, action: 'organization.deletion_cancelled' });
}

/** Irreversibly remove tenant data. Billing records are kept (anonymised) for accounting. */
export async function purgeOrganization(orgId) {
  await db.transaction(async (trx) => {
    for (const t of ['messages', 'conversations', 'visitors', 'contacts', 'campaigns', 'automations', 'integrations', 'canned_responses', 'knowledge_articles', 'webhooks', 'custom_domains', 'api_keys', 'invitations', 'websites', 'businesses', 'memberships', 'departments', 'usage_counters', 'usage_alerts']) {
      await trx(t).where({ org_id: orgId }).delete();
    }
    await trx('organizations').where({ id: orgId }).update({ name: 'Deleted workspace', branding: toJson({}), settings: toJson({}), billing_details: null, deleted_at: now(), lifecycle_status: 'deleted' });
    await audit({ orgId, actorType: 'system', action: 'organization.purged' }, trx);
  });
}
