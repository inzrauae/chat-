import { db, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { notifyUser } from './notifications.js';

/** Sales pipeline: every contact sits in one stage. "Won" records the sale (and its value) for the which-source-brings-sales report. */
export const STAGES = ['new', 'interested', 'quotation', 'won', 'lost'];

/** Stage / deal value / owner change on a contact: keeps the stage dates right. Returns the update to apply. */
export function stagePatch(contact, { stage, deal_value, owner_user_id }, reason = 'manual') {
  const upd = {};
  if (stage !== undefined && stage !== contact.stage) {
    if (!STAGES.includes(stage)) throw badRequest('Unknown stage');
    upd.stage = stage; upd.stage_changed_at = now(); upd.stage_reason = reason; // manual, or the automatic rule that moved it
    upd.won_at = stage === 'won' ? now() : null;
  }
  if (deal_value !== undefined) upd.deal_value = deal_value === null || deal_value === '' ? null : Math.max(0, Number(deal_value) || 0);
  if (owner_user_id !== undefined) upd.owner_user_id = owner_user_id || null;
  return upd;
}

/**
 * Leads and sales per traffic source: contacts created in the period, how many were won, and their value.
 * `days` = 30, 90… or 0 for all time.
 */
export async function sourceReport(orgId, days) {
  const q = db('contacts').where({ org_id: orgId });
  if (days > 0) q.where('created_at', '>=', new Date(Date.now() - days * 86400000).toISOString());
  const rows = await q.select('source', 'stage', 'deal_value');
  const out = {};
  for (const r of rows) {
    const k = r.source || 'none';
    const o = (out[k] ||= { leads: 0, won: 0, won_value: 0, lost: 0, open: 0 });
    o.leads++;
    if (r.stage === 'won') { o.won++; o.won_value += Number(r.deal_value) || 0; } else if (r.stage === 'lost') o.lost++; else o.open++;
  }
  return out;
}

/** Leads and sales per ad keyword (utm_term) in the period, best first. */
export async function keywordReport(orgId, days) {
  const q = db('contacts').where({ org_id: orgId }).whereNotNull('utm_term').where('utm_term', '!=', '');
  if (days > 0) q.where('created_at', '>=', new Date(Date.now() - days * 86400000).toISOString());
  const out = {};
  for (const r of await q.select('utm_term', 'source', 'stage', 'deal_value')) {
    const k = r.utm_term.trim().toLowerCase();
    const o = (out[k] ||= { keyword: r.utm_term.trim(), source: r.source, leads: 0, won: 0, won_value: 0, lost: 0 });
    o.leads++;
    if (r.stage === 'won') { o.won++; o.won_value += Number(r.deal_value) || 0; } else if (r.stage === 'lost') o.lost++;
  }
  return Object.values(out).sort((a, b) => b.won_value - a.won_value || b.won - a.won || b.leads - a.leads).slice(0, 30);
}

// ------------------------------------------------------------------ follow-up reminders (tasks)

const serializeTask = (t) => ({ ...t, done: !!t.done_at });

export async function listTasks(orgId, { userId, scope = 'mine', status = 'open', contactId, conversationId } = {}) {
  const q = db('tasks as t').leftJoin('contacts as c', 'c.id', 't.contact_id').leftJoin('users as u', 'u.id', 't.assigned_user_id').where('t.org_id', orgId)
    .select('t.*', 'c.name as contact_name', 'c.phone as contact_phone', 'c.email as contact_email', 'u.name as assigned_name');
  if (scope === 'mine') q.where((x) => x.where('t.assigned_user_id', userId).orWhere((y) => y.whereNull('t.assigned_user_id').where('t.created_by', userId)));
  if (contactId) q.where('t.contact_id', contactId);
  if (conversationId) q.where('t.conversation_id', conversationId);
  if (status === 'open') q.whereNull('t.done_at').orderBy('t.due_at', 'asc');
  else if (status === 'done') q.whereNotNull('t.done_at').orderBy('t.done_at', 'desc').limit(50);
  else q.orderBy('t.due_at', 'asc');
  return (await q.limit(500)).map(serializeTask);
}

/** Open follow-ups due by the end of today (overdue included) for a user: the number on the menu. */
export async function dueCount(orgId, userId, endOfToday) {
  const r = await db('tasks').where({ org_id: orgId }).whereNull('done_at').where('due_at', '<=', endOfToday)
    .where((x) => x.where('assigned_user_id', userId).orWhere((y) => y.whereNull('assigned_user_id').where('created_by', userId))).count({ n: '*' }).first();
  return Number(r.n);
}

export async function createTask(orgId, user, { title, due_at, contact_id, conversation_id, assigned_user_id }) {
  if (contact_id && !(await db('contacts').where({ id: contact_id, org_id: orgId }).first())) throw notFound('Contact not found');
  if (conversation_id) {
    const c = await db('conversations').where({ id: conversation_id, org_id: orgId }).first();
    if (!c) throw notFound('Conversation not found');
    contact_id ||= c.contact_id || null;
  }
  if (assigned_user_id && !(await db('memberships').where({ org_id: orgId, user_id: assigned_user_id, status: 'active' }).first())) throw badRequest('That person is not in this workspace');
  const row = { id: uuid(), org_id: orgId, title: String(title).trim().slice(0, 300), due_at: new Date(due_at).toISOString(), contact_id: contact_id || null, conversation_id: conversation_id || null,
    assigned_user_id: assigned_user_id || user.id, created_by: user.id, created_at: now() };
  await db('tasks').insert(row);
  return serializeTask(row);
}

export async function updateTask(orgId, id, { title, due_at, done, assigned_user_id }) {
  const t = await db('tasks').where({ id, org_id: orgId }).first();
  if (!t) throw notFound('Follow-up not found');
  const upd = {};
  if (title !== undefined) upd.title = String(title).trim().slice(0, 300);
  if (due_at !== undefined) { upd.due_at = new Date(due_at).toISOString(); upd.notified_at = null; } // moved: remind again at the new time
  if (done !== undefined) upd.done_at = done ? now() : null;
  if (assigned_user_id !== undefined) {
    if (assigned_user_id && !(await db('memberships').where({ org_id: orgId, user_id: assigned_user_id, status: 'active' }).first())) throw badRequest('That person is not in this workspace');
    upd.assigned_user_id = assigned_user_id || null; upd.notified_at = null;
  }
  if (Object.keys(upd).length) await db('tasks').where({ id }).update(upd);
  return serializeTask({ ...t, ...upd });
}

export async function deleteTask(orgId, id) {
  if (!(await db('tasks').where({ id, org_id: orgId }).del())) throw notFound('Follow-up not found');
}

/** Reminder when a follow-up is due: 🔔 in the dashboard (with sound) and an email, once per due time. */
export async function sendDueReminders() {
  const due = await db('tasks as t').leftJoin('contacts as c', 'c.id', 't.contact_id').whereNull('t.done_at').whereNull('t.notified_at').where('t.due_at', '<=', now())
    .select('t.*', 'c.name as contact_name', 'c.phone as contact_phone').limit(100);
  for (const t of due) {
    await db('tasks').where({ id: t.id }).update({ notified_at: now() });
    const who = t.assigned_user_id || t.created_by;
    if (!who) continue;
    const about = [t.contact_name, t.contact_phone].filter(Boolean).join(' · ');
    await notifyUser(who, t.org_id, 'task_due', { title: `⏰ Follow-up: ${t.title}`, body: about ? `${t.title} (${about})` : t.title,
      action_url: t.conversation_id ? `/app#/inbox/${t.conversation_id}` : t.contact_id ? `/app#/contacts/${t.contact_id}` : '/app#/tasks', action_label: 'Open' }, `task:${t.id}:${t.due_at}`).catch((e) => console.error('[tasks]', e.message));
  }
  return due.length;
}

export function startReminders() {
  const tick = () => sendDueReminders().catch((e) => console.error('[tasks]', e.message));
  setInterval(tick, 60000).unref?.();
  setTimeout(tick, 15000).unref?.();
}
