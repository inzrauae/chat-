import { readFileSync } from 'node:fs';

/**
 * Overture Maps place → a row of overture_places: Lead finder business type, district, contact details.
 * Shared by the worker thread (which reads the release) and the tests.
 */

// District borders (simplified, from Overture Maps divisions, ODbL): { 'LK-11': [ring, …], … }, ring = [[lon, lat], …].
const DISTRICTS = JSON.parse(readFileSync(new URL('../lib/lk-districts.json', import.meta.url), 'utf8'));
const inRing = (x, y, r) => { let o = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [xi, yi] = r[i]; const [xj, yj] = r[j]; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) o = !o; } return o; };
/** The district a point is in; a point just off the coast goes to the nearest district. */
export function districtOf(lon, lat) {
  for (const [code, rings] of Object.entries(DISTRICTS)) if (rings.some((r) => inRing(lon, lat, r))) return code;
  let best = null; let bd = 0.05 ** 2; // at most ~5 km out to sea
  for (const [code, rings] of Object.entries(DISTRICTS)) for (const r of rings) for (const [x, y] of r) { const d = (x - lon) ** 2 + (y - lat) ** 2; if (d < bd) { bd = d; best = code; } }
  return best;
}

// Lead finder business type ← Overture taxonomy path (e.g. "shopping>specialty_store>hardware_home_and_garden_store>hardware_store"). First match wins.
export const OVERTURE_CATEGORIES = [
  ['pharmacies', /pharmacy_and_drug_store/],
  ['bakeries', /^food_and_drink>casual_eatery>(bakery|dessert_shop|candy_store)/],
  ['restaurants', /^food_and_drink(>(restaurant|casual_eatery|non_alcoholic_beverage_venue)|$)/],
  ['hotels', /^lodging/],
  ['supermarkets', /^shopping>(food_and_beverage_store|convenience_store|warehouse_club_store|department_store)/],
  ['jewellery', /jewelry/],
  ['clothing', /^shopping>fashion_and_apparel_store(?!>(eyewear_store))|fabric_store|textile_manufacturer|sewing_and_alterations/],
  ['electronics', /electronics_store|computer_store|computer_hardware_company|it_service_and_computer_repair|mobile_phone/],
  ['hardware', /hardware_home_and_garden_store(>(hardware_store|building_supply_store|home_improvement_store|lighting_store|paint_store)|$)/],
  ['furniture', /furniture_store|home_goods_store|interior_design|linen_store/],
  ['bookshops', /books_music_and_video_store|office_supplies|stationery|printing_service/],
  ['vehicles', /^travel_and_transportation>vehicle_service|vehicle_parts_store|vehicle_dealer|auto_company|tire_dealer/],
  ['salons', /personal_or_beauty_service|beauty_supply_store|personal_care_and_beauty_store|wellness_service>spa/],
  ['clinics', /^health_care/],
  ['schools', /^education/],
  ['gyms', /sport_or_fitness_facility/],
  ['travel', /^travel_and_transportation>travel_service|travel_company/],
  ['industry', /manufacturer|industrial_company|commercial_industrial|b2b_industrial|machine_shop|metal_fabricator/],
  ['offices', /^services_and_business>(professional_service|corporate_or_business_office|financial_service|real_estate_service|technical_service|design_service|b2b_service)/],
];
export const lfCategoryOf = (path) => (path ? OVERTURE_CATEGORIES.find(([, re]) => re.test(path))?.[0] || null : null);

const clip = (s, n) => (s === undefined || s === null || s === '' ? null : String(s).trim().slice(0, n) || null);
const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : []);
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

/** One Overture place → a row, or null (closed, no name, outside Sri Lanka, or nothing to contact it by). */
export function placeRow(r, release) {
  const name = clip(r.names?.primary, 200); if (!name) return null;
  if (r.operating_status && r.operating_status !== 'open') return null;
  const addr = (r.addresses || [])[0] || {};
  if (addr.country && addr.country !== 'LK') return null;
  const lon = r.bbox?.xmin; const lat = r.bbox?.ymin;
  const district = districtOf(lon, lat); if (!district) return null;
  const emails = [...new Set(list(r.emails).map((e) => e.trim().toLowerCase()).filter((e) => EMAIL.test(e)))].slice(0, 5);
  const websites = list(r.websites); const phones = list(r.phones); const socials = list(r.socials).slice(0, 5);
  if (!emails.length && !websites.length && !phones.length && !socials.length) return null;
  const path = (r.taxonomy?.hierarchy || []).join('>') || null;
  return {
    id: String(r.id).slice(0, 64), name, lf_category: lfCategoryOf(path), categories: clip(path, 300), district, lat, lon,
    address: clip(addr.freeform, 300), city: clip(addr.locality, 100), phone: clip(phones[0], 50), website: clip(websites[0], 500),
    emails: JSON.stringify(emails), socials: JSON.stringify(socials), confidence: typeof r.confidence === 'number' ? r.confidence : null, release,
  };
}
