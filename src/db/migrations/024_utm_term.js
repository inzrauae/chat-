/**
 * The ad keyword (utm_term, e.g. Google Ads "{keyword}" in the Final URL suffix) is kept like the campaign: on each visit,
 * the visitor's latest entry, and the lead's first touch. Older visits get it from their landing page.
 */
const term = (u) => { try { const q = new URL(u).searchParams; const t = (q.get('utm_term') || q.get('keyword') || '').trim(); return t ? t.slice(0, 200) : null; } catch { return null; } };

export async function up(knex) {
  for (const tb of ['visits', 'visitors', 'contacts']) await knex.schema.alterTable(tb, (t) => { t.string('utm_term', 200); });
  for (const tb of ['visits', 'visitors']) {
    const rows = await knex(tb).where((q) => q.where('landing_url', 'like', '%utm_term=%').orWhere('landing_url', 'like', '%keyword=%')).select('id', 'landing_url');
    for (const r of rows) { const t = term(r.landing_url); if (t) await knex(tb).where({ id: r.id }).update({ utm_term: t }); }
  }
  // Leads: the keyword of the visit that brought them (their visitor's first visit with a keyword and the same source).
  const leads = await knex('contacts').whereNotNull('source').select('id', 'source');
  for (const c of leads) {
    const v = await knex('visits as v').join('visitors as r', 'r.id', 'v.visitor_id').where('r.contact_id', c.id).where('v.source', c.source).whereNotNull('v.utm_term')
      .orderBy('v.created_at').first('v.utm_term');
    if (v) await knex('contacts').where({ id: c.id }).update({ utm_term: v.utm_term });
  }
}

export async function down(knex) {
  for (const tb of ['visits', 'visitors', 'contacts']) await knex.schema.alterTable(tb, (t) => { t.dropColumn('utm_term'); });
}
