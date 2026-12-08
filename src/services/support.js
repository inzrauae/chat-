import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid, randomString } from '../lib/crypto.js';
import { notFound, forbidden } from '../lib/errors.js';
import { notifyUser } from './notifications.js';

/** Subscriber support centre. Completely separate from the live-chat conversations subscribers handle. */
export const TICKET_CATEGORIES = ['billing', 'technical', 'account', 'feature_request', 'bug_report', 'other'];
export const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'];
export const TICKET_STATUSES = ['open', 'in_progress', 'waiting_customer', 'resolved', 'closed'];

export async function createTicket(orgId, user, { category, priority, subject, body, attachments }) {
  const t = { id: uuid(), org_id: orgId, user_id: user.id, number: `T-${randomString(6).toUpperCase()}`, category, priority: priority || 'normal', subject, status: 'open', created_at: now() };
  await db('support_tickets').insert(t);
  await db('support_ticket_messages').insert({ id: uuid(), ticket_id: t.id, author_user_id: user.id, is_staff: false, body, attachments: toJson(attachments || []), created_at: now() });
  return t;
}

export async function ticketWithMessages(ticketId, { orgId, staff = false } = {}) {
  const t = await db('support_tickets').where({ id: ticketId }).first();
  if (!t || (!staff && t.org_id !== orgId)) throw notFound('Ticket not found');
  const msgs = await db('support_ticket_messages as m').leftJoin('users as u', 'u.id', 'm.author_user_id').where('m.ticket_id', t.id).orderBy('m.created_at')
    .select('m.*', 'u.name as author_name');
  return { ...t, messages: msgs.map((m) => ({ ...m, attachments: fromJson(m.attachments, []), is_staff: !!m.is_staff })) };
}

export async function replyTicket(ticketId, user, body, { orgId, staff = false, attachments } = {}) {
  const t = await db('support_tickets').where({ id: ticketId }).first();
  if (!t || (!staff && t.org_id !== orgId)) throw notFound('Ticket not found');
  if (!staff && t.status === 'closed') throw forbidden('This ticket is closed. Please open a new ticket.');
  await db('support_ticket_messages').insert({ id: uuid(), ticket_id: t.id, author_user_id: user.id, is_staff: staff, body, attachments: toJson(attachments || []), created_at: now() });
  await db('support_tickets').where({ id: t.id }).update({ status: staff ? 'waiting_customer' : 'open', updated_at: now() });
  if (staff) await notifyUser(t.user_id, t.org_id, 'support_reply', { title: `Reply on ticket ${t.number}`, body: `Our support team replied to "${t.subject}".`, action_url: `/app#/support/${t.id}`, action_label: 'View reply' });
}
