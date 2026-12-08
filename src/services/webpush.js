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
