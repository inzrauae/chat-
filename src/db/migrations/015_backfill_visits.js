import crypto from 'node:crypto';

/**
 * Traffic sources history: visitors from before visit tracking started get one visit each (their first visit, on the day they
 * first came, with the source 014 worked out from their referrer), so the dashboard's last-7-days numbers are complete.
 */
export async function up(knex) {
  const rows = await knex('visitors as v').leftJoin('visits as x', 'x.visitor_id', 'v.id').whereNull('x.id')
    .select('v.id', 'v.org_id', 'v.website_id', 'v.source', 'v.source_detail', 'v.utm_campaign', 'v.created_at');
  for (let i = 0; i < rows.length; i += 200) {
    await knex('visits').insert(rows.slice(i, i + 200).map((v) => ({ id: crypto.randomUUID(), org_id: v.org_id, website_id: v.website_id, visitor_id: v.id,
      source: v.source || 'direct', source_detail: v.source_detail, utm_campaign: v.utm_campaign, landing_url: null, created_at: v.created_at })));
  }
}

export async function down(knex) {
  await knex('visits').whereNull('landing_url').del();
}
