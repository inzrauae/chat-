import * as webpush from 'web-push';
import { config } from '../config.js';
import { db, fromJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { badRequest } from '../lib/errors.js';

function configured() {
  return !!(config.webPush.publicKey && config.webPush.privateKey);
}

export function publicPushKey() {
  return configured() ? config.webPush.publicKey : null;
}

function setup() {
  if (!configured()) return false;
  webpush.setVapidDetails(config.webPush.subject, config.webPush.publicKey, config.webPush.privateKey);
  return true;
}

export async function saveSubscription(orgId, userId, subscription, userAgent) {
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    throw new Error('Invalid push subscription');
  }
  const endpoint = String(subscription.endpoint);
  const existing = await db('push_subscriptions').where({ org_id: orgId, user_id: userId, endpoint }).first();
  const row = {
    p256dh: String(subscription.keys.p256dh).slice(0, 500),
    auth: String(subscription.keys.auth).slice(0, 500),
    user_agent: String(userAgent || '').slice(0, 500),
    updated_at: now(),
  };
  if (existing) {
    await db('push_subscriptions').where({ id: existing.id }).update(row);
    return existing.id;
  }
  const id = uuid();
  await db('push_subscriptions').insert({ id, org_id: orgId, user_id: userId, endpoint, ...row, created_at: now() });
  return id;
}

export async function removeSubscription(orgId, userId, endpoint) {
  await db('push_subscriptions').where({ org_id: orgId, user_id: userId, endpoint: String(endpoint) }).delete();
}

async function deliveryTargets(orgId, conversation) {
  const candidates = new Map();
  if (conversation.assigned_user_id) {
    const assigned = await db('memberships').where({ org_id: orgId, user_id: conversation.assigned_user_id, status: 'active' }).first();
    if (assigned) candidates.set(assigned.user_id, assigned);
  } else {
    let q = db('memberships').where({ org_id: orgId, status: 'active', availability: 'online' });
    if (conversation.department_id) q = q.andWhere((x) => x.where({ department_id: conversation.department_id }).orWhereIn('role', ['owner', 'admin']));
    for (const m of await q) candidates.set(m.user_id, m);
  }
  const targets = [];
  for (const [userId, membership] of candidates) {
    const prefs = fromJson(membership.notification_preferences, {});
    if (prefs.unassigned_only && conversation.assigned_user_id) continue;
    if (prefs.web_push !== false && prefs.new_messages !== false) targets.push(userId);
  }
  return targets;
}

async function logDelivery({ orgId, userId, subscriptionId, conversationId, messageId, status, statusCode, error }) {
  await db('push_delivery_logs').insert({
    id: uuid(), org_id: orgId, user_id: userId, subscription_id: subscriptionId,
    conversation_id: conversationId, message_id: messageId, status, status_code: statusCode || null,
    error: error ? String(error).slice(0, 1000) : null, created_at: now(),
  });
}

export async function sendVisitorPush({ conversation, message, visitor, website }) {
  if (!setup()) return { configured: false, sent: 0 };
  const targets = await deliveryTargets(conversation.org_id, conversation);
  let sent = 0;
  for (const userId of targets) {
    const subscriptions = await db('push_subscriptions').where({ org_id: conversation.org_id, user_id: userId });
    for (const sub of subscriptions) {
      const duplicate = await db('push_delivery_logs').where({
        subscription_id: sub.id, conversation_id: conversation.id, message_id: message.id,
      }).where({ status: 'sent' }).first();
      if (duplicate) continue;

      const payload = JSON.stringify({
        title: `New customer message · ${website.name}`,
        body: `${visitor.name || 'A visitor'} started or replied to a conversation`,
        conversationId: conversation.id,
        url: `${config.appUrl}/app#/inbox/${conversation.id}`,
      });
      try {
        await webpush.sendNotification({
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        }, payload, { TTL: 3600, timeout: 10000 });
        await db('push_subscriptions').where({ id: sub.id }).update({ last_used_at: now(), updated_at: now() });
        await logDelivery({ orgId: conversation.org_id, userId, subscriptionId: sub.id, conversationId: conversation.id, messageId: message.id, status: 'sent', statusCode: 201 });
        sent += 1;
      } catch (e) {
        const code = e.statusCode || null;
        if (code === 404 || code === 410) {
          await db('push_subscriptions').where({ id: sub.id }).delete();
          await logDelivery({ orgId: conversation.org_id, userId, subscriptionId: null, conversationId: conversation.id, messageId: message.id, status: 'expired', statusCode: code, error: e.message });
        } else {
          await logDelivery({ orgId: conversation.org_id, userId, subscriptionId: sub.id, conversationId: conversation.id, messageId: message.id, status: 'failed', statusCode: code, error: e.message });
        }
      }
    }
  }
  return { configured: true, sent };
}

export async function sendPushTest(orgId, userId) {
  if (!setup()) throw badRequest('Web Push is not configured');
  const subs = await db('push_subscriptions').where({ org_id: orgId, user_id: userId });
  if (!subs.length) throw badRequest('Enable notifications on this device first');
  let sent = 0;
  for (const sub of subs) {
    try {
      await webpush.sendNotification({
        endpoint: sub.endpoint,
        keys: { p256dh: sub.p256dh, auth: sub.auth },
      }, JSON.stringify({ title: 'Applantics test notification', body: 'Browser notifications are working.', conversationId: null, url: `${config.appUrl}/app` }), { TTL: 3600, timeout: 10000 });
      await logDelivery({ orgId, userId, subscriptionId: sub.id, status: 'sent', statusCode: 201 });
      sent += 1;
    } catch (e) {
      const code = e.statusCode || null;
      if (code === 404 || code === 410) await db('push_subscriptions').where({ id: sub.id }).delete();
      await logDelivery({ orgId, userId, subscriptionId: code === 404 || code === 410 ? null : sub.id, status: code === 404 || code === 410 ? 'expired' : 'failed', statusCode: code, error: e.message });
    }
  }
  return { sent };
}

// ------------------------------------------------------------------ every bell notification on the desktop
/**
 * Which 🔔 notifications also pop up on the desktop, grouped by the setting that turns them on or off.
 * Anything not listed (welcome mail, setup reminders) stays in the bell only.
 */
export const PUSH_GROUPS = {
  new_messages: ['offline_message'],
  chat_assigned: ['chat_assigned'],
  task_due: ['task_due', 'lead_update'], // follow-ups and sales pipeline news (new interested lead, may have paid…)
  connection_problem: ['connection_problem'],
  account: ['payment_failed', 'payment_confirmation', 'invoice_delivery', 'subscription_renewal', 'payment_reminder', 'suspension_warning',
    'account_suspended', 'subscription_cancelled', 'trial_expired', 'usage_limit_reached', 'usage_limit_warning', 'storage_limit_warning', 'support_reply', 'deletion_scheduled'],
};
const GROUP_OF = Object.fromEntries(Object.entries(PUSH_GROUPS).flatMap(([g, types]) => types.map((t) => [t, g])));
export const PREF_DEFAULTS = { web_push: true, new_messages: true, chat_assigned: true, task_due: true, connection_problem: true, account: true, unassigned_only: false };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Send to one device; retries once on a temporary failure, removes devices the browser has dropped. */
async function deliver(sub, payload, ttl) {
  for (let attempt = 1; ; attempt++) {
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload), { TTL: ttl, timeout: 10000 });
      await db('push_subscriptions').where({ id: sub.id }).update({ last_used_at: now(), updated_at: now() });
      return { status: 'sent', code: 201 };
    } catch (e) {
      const code = e.statusCode || null;
      if (code === 404 || code === 410) { await db('push_subscriptions').where({ id: sub.id }).delete(); return { status: 'expired', code, error: e.message }; }
      const temporary = !code || code === 429 || code >= 500;
      if (temporary && attempt < 2 && !config.isTest) { await sleep(2000); continue; }
      return { status: 'failed', code, error: e.message };
    }
  }
}

/** Pop up a 🔔 notification on all of this person's devices (if their settings allow it). Never includes secrets or customer details beyond the title/body already shown in the bell. */
export async function sendUserPush(orgId, userId, type, payload) {
  const group = GROUP_OF[type];
  if (!group || !orgId || !setup()) return { sent: 0 };
  const m = await db('memberships').where({ org_id: orgId, user_id: userId, status: 'active' }).first();
  if (!m) return { sent: 0 };
  const prefs = { ...PREF_DEFAULTS, ...fromJson(m.notification_preferences, {}) };
  if (prefs.web_push === false || prefs[group] === false) return { sent: 0 };
  const url = payload.action_url || '/app';
  const conv = /#\/inbox\/([\w-]+)/.exec(url)?.[1] || null;
  const body = { title: String(payload.title || 'Applantics LiveChat').slice(0, 120), body: String(payload.body || '').slice(0, 240),
    url: url.startsWith('http') ? url : `${config.appUrl}${url}`, conversationId: conv, tag: conv ? `conversation-${conv}` : `${type}-${Date.now()}` };
  let sent = 0;
  for (const sub of await db('push_subscriptions').where({ org_id: orgId, user_id: userId })) {
    const r = await deliver(sub, body, type === 'task_due' || type === 'connection_problem' ? 4 * 3600 : 3600);
    await logDelivery({ orgId, userId, subscriptionId: r.status === 'expired' ? null : sub.id, conversationId: null, messageId: null, status: r.status, statusCode: r.code, error: r.error });
    if (r.status === 'sent') sent += 1;
  }
  return { sent };
}

// ------------------------------------------------------------------ devices
const deviceName = (ua = '') => {
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone / iPad' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
};
/** This person's devices with notifications on. `endpoint_tail` lets a browser recognise itself without exposing the full push address. */
export async function listDevices(orgId, userId) {
  return (await db('push_subscriptions').where({ org_id: orgId, user_id: userId }).orderBy('created_at', 'desc'))
    .map((s) => ({ id: s.id, name: deviceName(s.user_agent), created_at: s.created_at, last_used_at: s.last_used_at, endpoint_tail: String(s.endpoint).slice(-24) }));
}
export async function removeDevice(orgId, userId, id) {
  const n = await db('push_subscriptions').where({ org_id: orgId, user_id: userId, id }).delete();
  if (!n) throw badRequest('Device not found');
}
