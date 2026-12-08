import { db, toJson, now } from '../db/index.js';
import { uuid } from './crypto.js';

export async function audit({ orgId = null, actorId = null, actorType = 'user', action, targetType, targetId, meta, ip }, trx = db) {
  await trx('audit_logs').insert({
    id: uuid(), org_id: orgId, actor_user_id: actorId, actor_type: actorType, action,
    target_type: targetType || null, target_id: targetId || null, meta: meta ? toJson(meta) : null, ip: ip || null, created_at: now(),
  });
}
