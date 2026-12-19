import { classifySource, isLocalUrl } from '../../lib/traffic.js';

/**
 * - Test copies of a website on a developer's computer (localhost, 192.168.x.x…) are not visitors: they become 'bot' like robots, and their visits go.
 * - WhatsApp's link wrapper (l.wl.co) and social apps (com.pinterest…) were counted as other websites: they are social media.
 */
export async function up(knex) {
  const local = (await knex('visitors').whereNot('source', 'bot').orWhereNull('source').select('id', 'current_url', 'landing_url'))
    .filter((v) => isLocalUrl(v.landing_url) || (!v.landing_url && isLocalUrl(v.current_url))).map((v) => v.id);
  for (let i = 0; i < local.length; i += 200) {
    const ids = local.slice(i, i + 200);
    await knex('visitors').whereIn('id', ids).update({ source: 'bot', source_detail: null });
    await knex('visits').whereIn('visitor_id', ids).del();
  }
  const visits = await knex('visits').where('landing_url', 'like', 'http://localhost%').orWhere('landing_url', 'like', 'http://127.%').orWhere('landing_url', 'like', 'http://192.168.%').select('id', 'landing_url');
  const ids = visits.filter((v) => isLocalUrl(v.landing_url)).map((v) => v.id);
  if (ids.length) await knex('visits').whereIn('id', ids).del();

  // Referral details that are really social media: reclassify from the referring domain alone.
  const social = (d) => { const c = classifySource({ url: 'https://site.invalid/', referrer: `https://${d}/` }); return c.source === 'social' ? c.detail : null; };
  for (const table of ['visits', 'visitors', 'contacts']) {
    const rows = await knex(table).where({ source: 'referral' }).whereNotNull('source_detail').distinct('source_detail');
    for (const r of rows) { const s = social(r.source_detail); if (s) await knex(table).where({ source: 'referral', source_detail: r.source_detail }).update({ source: 'social', source_detail: s }); }
  }
  const convs = await knex('conversations').where({ source: 'referral' }).whereIn('visitor_id', knex('visits').where({ source: 'social' }).select('visitor_id')).select('id', 'visitor_id', 'created_at');
  for (const c of convs) {
    const v = await knex('visits').where({ visitor_id: c.visitor_id }).where('created_at', '<=', c.created_at).orderBy('created_at', 'desc').first();
    if (v?.source === 'social') await knex('conversations').where({ id: c.id }).update({ source: 'social' });
  }
}

export async function down() { /* data clean-up: nothing to undo */ }
