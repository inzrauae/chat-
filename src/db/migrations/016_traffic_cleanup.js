import { classifySource, isBot } from '../../lib/traffic.js';

/**
 * Traffic sources clean-up for visitors recorded before these rules existed:
 * robots (Googlebot, Google's ad checker…) become 'bot' and leave the visit counts; WhatsApp / email inbox customers (never on a website)
 * leave them too; "direct" visitors are re-checked with their browser (Facebook / Instagram / TikTok app) and Google's newer ad tag.
 */
export async function up(knex) {
  const rows = await knex('visitors').select('id', 'user_agent', 'current_url', 'referrer', 'source');
  for (const v of rows) {
    if (isBot(v.user_agent)) {
      await knex('visitors').where({ id: v.id }).update({ source: 'bot', source_detail: null });
      await knex('visits').where({ visitor_id: v.id }).del();
      continue;
    }
    if (!v.user_agent && !v.current_url) { // created by the WhatsApp / Messenger / email inbox, not a website visit
      await knex('visits').where({ visitor_id: v.id }).del();
      continue;
    }
    if (v.source && v.source !== 'direct') continue;
    const c = classifySource({ url: v.current_url || '', referrer: v.referrer || '', userAgent: v.user_agent || '' });
    if (c.source === 'direct') continue;
    await knex('visitors').where({ id: v.id }).update({ source: c.source, source_detail: c.detail });
    await knex('visits').where({ visitor_id: v.id, source: 'direct' }).update({ source: c.source, source_detail: c.detail });
    await knex('conversations').where({ visitor_id: v.id }).where((q) => q.where('source', 'direct').orWhereNull('source')).update({ source: c.source });
  }
}

export async function down() { /* data clean-up: nothing to undo */ }
