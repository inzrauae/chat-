/**
 * Lead finder: a local copy of the Sri Lankan businesses in Overture Maps (free, open data), refreshed with each
 * monthly Overture release, so searches by type, district and keywords are instant. found_leads gains socials
 * (Facebook / Instagram pages a business lists).
 */
export async function up(knex) {
  await knex.schema.createTable('overture_places', (t) => {
    t.string('id', 64).primary(); // Overture place id
    t.string('name', 200).notNullable();
    t.string('lf_category', 40).index(); // Lead finder CATEGORIES key, or null
    t.string('categories', 300); // Overture taxonomy, e.g. shopping>specialty_store>hardware_store
    t.string('district', 10).index(); // LK-11 …
    t.float('lat'); t.float('lon');
    t.string('address', 300); t.string('city', 100);
    t.string('phone', 50); t.string('website', 500);
    t.text('emails'); t.text('socials'); // JSON arrays
    t.float('confidence');
    t.string('release', 40).index(); // Overture release the row came from
  });
  await knex.schema.createTable('overture_sync', (t) => {
    t.string('id', 10).primary(); // 'lk'
    t.string('release', 40); t.integer('count'); t.string('synced_at', 32); t.string('checked_at', 32); t.string('last_error', 500);
  });
  await knex.schema.alterTable('found_leads', (t) => { t.text('socials'); });
}

export async function down(knex) {
  await knex.schema.alterTable('found_leads', (t) => { t.dropColumn('socials'); });
  await knex.schema.dropTableIfExists('overture_sync');
  await knex.schema.dropTableIfExists('overture_places');
}
