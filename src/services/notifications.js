import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { sendMail } from '../lib/mailer.js';
import { config } from '../config.js';
import { orgMailEnabled, sendOrgMail } from './email.js';
import { bus } from '../lib/bus.js';
import { sendUserPush } from './webpush.js';

const ORG_MAIL_TYPES = new Set(['offline_message']);

/**
 * Lifecycle & product notifications: stored in-app and delivered by email.
 * `dedupeKey` guarantees an automated reminder is only ever sent once.
 */
export async function notifyUser(userId, orgId, type, payload, dedupeKey, { email = true } = {}) {
  const user = await db('users').where({ id: userId }).first();
  if (!user) return false;
  if (dedupeKey) {
    const exists = await db('notifications').where({ dedupe_key: dedupeKey }).first();
    if (exists) return false;
  }
  try {
    await db('notifications').insert({
      id: uuid(), org_id: orgId, user_id: userId, type, channel: 'in_app', dedupe_key: dedupeKey || null,
      payload: toJson(payload), created_at: now(), sent_at: now(),
    });
  } catch { return false; } // dedupe race
  // Live to the user's open dashboards: the 🔔 updates and a sound plays.
  bus.emit('notification.created', { userId, orgId, notification: { type, title: payload.title, body: payload.body || '', action_url: payload.action_url || null, quiet: Boolean(payload.quiet) } });
  // …and as a desktop notification on their devices with notifications turned on (works with the dashboard closed).
  sendUserPush(orgId, userId, type, payload).catch((e) => console.error('[webpush]', e.message));
  if (email) {
    const link = payload.action_url ? `\n\n${payload.action_label || 'Open'}: ${config.appUrl}${payload.action_url}` : '';
    const text = `Hi ${user.name},\n\n${payload.body}${link}\n\n— ${await platformName()}`;
    // Chat alerts go out from the workspace's own mailbox when it has connected one; billing/account mail stays on the platform address.
    let sent = false;
    if (orgId && ORG_MAIL_TYPES.has(type) && await orgMailEnabled(orgId, 'notify_team')) {
      sent = await sendOrgMail(orgId, { to: user.email, subject: payload.title, text }).catch((e) => { console.error('[mail] workspace SMTP failed, using platform mail:', e.message); return false; });
    }
    if (!sent) await sendMail({ to: user.email, subject: payload.title, text }).catch((e) => console.error('[mail]', e.message));
  }
  return true;
}

/**
 * A channel (WhatsApp, Facebook/Instagram, email inbox) stopped working: tell the workspace admins once,
 * when it changes from working to broken (at most once a day per connection).
 */
export async function connectionAlert(row, prevError, name, why) {
  if (prevError || !row?.org_id) return false;
  return notifyOrgAdmins(row.org_id, 'connection_problem', {
    title: `🔴 ${name} disconnected`, body: `${name} stopped working: ${why} Open Integrations to fix it.`,
    action_url: '/app#/integrations', action_label: 'Fix it',
  }, `conn:${row.id}:${new Date().toISOString().slice(0, 10)}`).catch((e) => { console.error('[notify]', e.message); return false; });
}

export async function notifyOrgAdmins(orgId, type, payload, dedupeKey, opts) {
  const admins = await db('memberships').where({ org_id: orgId, status: 'active' }).whereIn('role', ['owner', 'admin']);
  let sent = false;
  for (const m of admins) sent = (await notifyUser(m.user_id, orgId, type, payload, dedupeKey ? `${dedupeKey}:${m.user_id}` : null, opts)) || sent;
  return sent;
}

export async function listNotifications(userId, orgId) {
  const rows = await db('notifications').where({ user_id: userId }).andWhere((q) => q.where({ org_id: orgId }).orWhereNull('org_id'))
    .orderBy('created_at', 'desc').limit(50);
  return rows.map((r) => ({ id: r.id, type: r.type, read_at: r.read_at, created_at: r.created_at, ...fromJson(r.payload, {}) }));
}

async function platformName() {
  const { getSetting } = await import('../lib/settings.js');
  return getSetting('platform_name');
}
