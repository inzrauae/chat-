/**
 * Pages each website visitor opened (one row per visitor and page, with a count), so campaigns can pick customers by what
 * they looked at ("visited the Restaurant POS page"). Filled from the visits and the visitors' current page for older data.
 */
export async function up(knex) {
  await knex.schema.createTable('visitor_pages', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable();
    t.string('website_id', 36);
    t.string('visitor_id', 36).notNullable();
    t.string('page', 500).notNullable(); // host + path, lower case, no query: possystem.lk/restaurant-pos
    t.string('title', 300);
    t.integer('views').notNullable().defaultTo(1);
    t.string('first_at', 32); t.string('last_at', 32);
    t.unique(['visitor_id', 'page']);
    t.index(['org_id', 'page']);
  });
  const { pageKey } = await import('../../services/interests.js');
  const seen = new Map();
  const add = (r, url, title, at) => { const page = pageKey(url); if (!page || !r.visitor_id) return; const k = `${r.visitor_id}|${page}`; const cur = seen.get(k);
    if (cur) { cur.views += 1; if (title && !cur.title) cur.title = title; if (at > cur.last_at) cur.last_at = at; if (at < cur.first_at) cur.first_at = at; return; }
    seen.set(k, { id: crypto.randomUUID(), org_id: r.org_id, website_id: r.website_id, visitor_id: r.visitor_id, page, title: title ? String(title).slice(0, 300) : null, views: 1, first_at: at, last_at: at }); };
  for (const r of await knex('visits').whereNotNull('visitor_id').whereNotNull('landing_url').select('org_id', 'website_id', 'visitor_id', 'landing_url', 'created_at')) add(r, r.landing_url, null, r.created_at);
  for (const v of await knex('visitors as v').join('websites as w', 'w.id', 'v.website_id').whereNotNull('v.current_url').select('w.org_id', 'v.website_id', 'v.id as visitor_id', 'v.current_url', 'v.current_title', 'v.last_seen_at', 'v.created_at')) {
    add(v, v.current_url, v.current_title, v.last_seen_at || v.created_at);
  }
  const rows = [...seen.values()];
  for (let i = 0; i < rows.length; i += 200) await knex('visitor_pages').insert(rows.slice(i, i + 200));
}
export async function down(knex) { await knex.schema.dropTable('visitor_pages'); }
