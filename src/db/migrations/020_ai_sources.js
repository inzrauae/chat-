import { aiName } from '../../lib/traffic.js';

/** AI assistants (ChatGPT, Gemini, Perplexity…) became their own traffic source: move what was recorded as organic search or another website. */
const OLD = ['organic', 'referral'];
export async function up(knex) {
  for (const table of ['visits', 'visitors', 'contacts']) {
    const rows = await knex(table).whereIn('source', OLD).whereNotNull('source_detail').distinct('source', 'source_detail');
    for (const r of rows) { const name = aiName(r.source_detail); if (name) await knex(table).where(r).update({ source: 'ai', source_detail: name }); }
  }
  // A chat keeps only the source name, so look at the visit it started from: the visitor's last one before the chat.
  const chats = await knex('conversations').whereIn('source', OLD).whereIn('visitor_id', knex('visits').where({ source: 'ai' }).select('visitor_id')).select('id', 'visitor_id', 'created_at');
  for (const c of chats) {
    const visit = await knex('visits').where({ visitor_id: c.visitor_id }).where('created_at', '<=', c.created_at).orderBy('created_at', 'desc').first();
    if (visit?.source === 'ai') await knex('conversations').where({ id: c.id }).update({ source: 'ai' });
  }
}

export async function down() { /* data clean-up: nothing to undo */ }
