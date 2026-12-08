import { db, fromJson, toJson, now } from '../db/index.js';
import { consume, getEntitlements } from './entitlements.js';
import { dispatch } from './webhooks.js';

/**
 * Rule engine: event + conditions (all must match) -> actions.
 * Conditions: { field: 'message.body'|'visitor.current_url'|'visitor.country'|'website.id'|'conversation.channel', op: 'contains'|'equals'|'starts_with'|'not_contains', value }
 * Actions: assign_department | assign_user | send_message | add_tag | close | webhook | enable_bot
 */
const get = (ctx, path) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), ctx);
function matches(ctx, c) {
  const v = String(get(ctx, c.field) ?? '').toLowerCase(); const t = String(c.value ?? '').toLowerCase();
  switch (c.op) {
    case 'contains': return v.includes(t);
    case 'not_contains': return !v.includes(t);
    case 'starts_with': return v.startsWith(t);
    case 'equals': default: return v === t;
  }
}

export async function runAutomations(orgId, event, ctx) {
  const rules = await db('automations').where({ org_id: orgId, event, is_active: true })
    .andWhere((q) => q.whereNull('website_id').orWhere({ website_id: ctx.website?.id || null }));
  if (!rules.length) return;
  const ent = await getEntitlements(orgId);
  if (!ent.features.has('automation') || ent.restricted) return;
  for (const rule of rules) {
    if (rule.is_advanced && !ent.features.has('advanced_automation')) continue;
    if (!fromJson(rule.conditions, []).every((c) => matches(ctx, c))) continue;
    try { await consume(orgId, 'automation_runs', 1, { ent }); } catch { return; } // quota exhausted: stop silently
    const { postMessage } = await import('./chat.js');
    for (const a of fromJson(rule.actions, [])) {
      const conv = await db('conversations').where({ id: ctx.conversation.id }).first();
      if (a.type === 'assign_department') await db('conversations').where({ id: conv.id }).update({ department_id: a.value });
      else if (a.type === 'assign_user') await db('conversations').where({ id: conv.id }).update({ assigned_user_id: a.value });
      else if (a.type === 'send_message') await postMessage(conv, { sender_type: 'bot', body: String(a.value) });
      else if (a.type === 'add_tag') await db('conversations').where({ id: conv.id }).update({ tags: toJson([...new Set([...fromJson(conv.tags, []), String(a.value)])]) });
      else if (a.type === 'close') await db('conversations').where({ id: conv.id }).update({ status: 'closed', closed_at: now() });
      else if (a.type === 'enable_bot') await db('conversations').where({ id: conv.id }).update({ bot_active: true });
      else if (a.type === 'webhook') await dispatch(orgId, 'automation.triggered', { rule: rule.name, conversation_id: conv.id }).catch(() => {});
    }
    await db('automations').where({ id: rule.id }).update({ run_count: rule.run_count + 1 });
  }
}
