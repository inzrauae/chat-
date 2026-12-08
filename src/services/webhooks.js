import { db, fromJson } from '../db/index.js';
import { hmacHex } from '../lib/crypto.js';
import { bus } from '../lib/bus.js';
import { config } from '../config.js';

export const WEBHOOK_EVENTS = ['conversation.created', 'conversation.closed', 'message.created', 'contact.created', 'visitor.identified'];

/** Deliver an event to all of an org's subscribed endpoints, signed with HMAC-SHA256. */
export async function dispatch(orgId, event, data) {
  const hooks = await db('webhooks').where({ org_id: orgId, is_active: true });
  for (const h of hooks) {
    const events = fromJson(h.events, []);
    if (events.length && !events.includes(event)) continue;
    const body = JSON.stringify({ event, org_id: orgId, data, sent_at: new Date().toISOString() });
    const ts = Math.floor(Date.now() / 1000);
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 5000);
    fetch(h.url, { method: 'POST', signal: ctl.signal, headers: { 'content-type': 'application/json', 'x-applantics-event': event, 'x-applantics-signature': `t=${ts},v1=${hmacHex(h.secret, `${ts}.${body}`)}` }, body })
      .then(async (r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); await db('webhooks').where({ id: h.id }).update({ failure_count: 0 }); })
      .catch(async () => {
        const n = h.failure_count + 1;
        await db('webhooks').where({ id: h.id }).update({ failure_count: n, is_active: n < 20 }); // auto-disable failing endpoints
      })
      .finally(() => clearTimeout(timer));
  }
}

export function startWebhookDispatcher() {
  if (config.isTest) return;
  bus.on('conversation.created', ({ orgId, conversation }) => dispatch(orgId, 'conversation.created', conversation).catch(() => {}));
  bus.on('message.created', ({ orgId, message }) => { if (!message.is_internal_note) dispatch(orgId, 'message.created', message).catch(() => {}); });
  bus.on('conversation.updated', ({ orgId, conversation }) => { if (conversation.status === 'closed') dispatch(orgId, 'conversation.closed', conversation).catch(() => {}); });
}
