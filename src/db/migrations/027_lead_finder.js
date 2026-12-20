/**
 * Lead finder: searches for businesses (a category in a district of Sri Lanka) from OpenStreetMap and, with the
 * workspace's own API key, Google Places; each business's website is then read for the contact email it publishes.
 */
export async function up(knex) {
  await knex.schema.createTable('lead_searches', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE').index();
    t.string('category', 40).notNullable(); // key of CATEGORIES, or 'custom'
    t.string('keyword', 120); // free words for Google (custom searches)
    t.string('area', 10).notNullable(); // ISO 3166-2 district code (LK-11…) or LK for the whole country
    t.string('source', 20).notNullable(); // osm | google
    t.string('status', 20).notNullable(); // running | paused | done | failed
    t.text('state'); // JSON: { fetched, next_page }
    t.integer('found_count').notNullable().defaultTo(0);
    t.string('last_error', 500);
    t.string('created_by', 36);
    t.string('created_at', 32).notNullable();
    t.string('updated_at', 32);
  });
  await knex.schema.createTable('found_leads', (t) => {
    t.string('id', 36).primary();
    t.string('org_id', 36).notNullable().references('organizations.id').onDelete('CASCADE');
    t.string('search_id', 36).references('lead_searches.id').onDelete('SET NULL').index();
    t.string('source', 20).notNullable();
    t.string('source_ref', 200).notNullable(); // OSM element (node/123) or Google place id
    t.string('name', 200).notNullable();
    t.string('category', 40);
    t.string('kind', 100); // what the source calls it (pharmacy, hotel…)
    t.string('address', 300);
    t.string('city', 100);
    t.string('phone', 50);
    t.string('website', 500);
    t.string('host', 200); // website host, to find the same business from another source
    t.text('emails'); // JSON [{ email, found_on }]
    t.string('status', 20).notNullable().defaultTo('new'); // new | added | ignored
    t.string('contact_id', 36);
    t.string('crawled_at', 32); // website read (or nothing to read)
    t.string('crawl_error', 300);
    t.string('created_at', 32).notNullable();
    t.unique(['org_id', 'source', 'source_ref']);
    t.index(['org_id', 'status']);
    t.index(['org_id', 'host']);
  });
}

export async function down(knex) {
  await knex.schema.dropTableIfExists('found_leads');
  await knex.schema.dropTableIfExists('lead_searches');
}
