import { districtOf } from './overture-map.js';
import { config } from '../config.js';

/**
 * Rainbow Pages (https://rainbowpages.lk, Sri Lanka Telecom's business directory): ~63,000 Sri Lankan businesses,
 * many with the email, website and phone the business itself registered. Its public listings API (the one the site's
 * own pages call; robots.txt allows it) is read by business category, 100 at a time, a few pages per step.
 *
 *  - Our business types map to Rainbow Pages categories by name (their list of ~2,000 categories, cached a day).
 *  - "Your own words": the categories whose name has the words, plus their own keyword search.
 *  - District: from the map point when the listing has one, else the town at the end of the address, else the
 *    landline area code. A business whose district cannot be told is left out of a district search.
 */
export const RAINBOW_API = () => process.env.RAINBOW_URL || 'https://rbp_api.sltds.lk/api/RBP';
const UA = 'ApplanticsLeadFinder/1.0 (+https://chat.applantics.com/lead-finder-bot)';
export const http = { // replaced in tests
  fetch: (...a) => (config.isTest ? Promise.reject(new Error('offline in tests')) : fetch(...a)),
  wait: (ms) => (config.isTest ? Promise.resolve() : new Promise((r) => setTimeout(r, ms))),
};
const PAGE = 100;
const PAGES_PER_STEP = 8; // ~800 businesses a step, a short pause between requests
const MAX_REQUESTS = 120; // per search

// Rainbow Pages category names for each Lead finder business type.
const TYPES = {
  restaurants: /restaurant|^cafe|^fast food|^food court|^caterers$/i,
  hotels: /\bhotels?\b|guest houses?|resorts?|villas?|bungalows|holiday homes?|rest houses?/i,
  supermarkets: /super ?markets?|grocer|provision|mini mart/i,
  pharmacies: /pharmac(y|ies)|chemists?\b/i,
  hardware: /^hardware|building materials|paint dealers|cement - retail/i,
  clothing: /^(garments?|textile dealers|sarees|wedding sarees|kids clothing|fashion|boutique(?! hotel| villa)|shoes$|tailors|dressmakers|clothing)/i,
  electronics: /mobile phones?|electronic|computer.*(dealers|sales|accessories)|home appliances/i,
  bakeries: /bakeries|bakers - retail|^cakes$|sweets|wedding cakes/i,
  bookshops: /book ?shops|book dealers|stationery|photo ?copying/i,
  furniture: /furniture|interior decorators/i,
  jewellery: /jewell/i,
  vehicles: /motor vehicle (dealers|repairing)|motor ?car|garages?|motor spare|tyre|three wheelers|motor ?cycle/i,
  salons: /salons?|saloons?|beauticians|hair ?dress|beauty culture|^spa$|ayurvedic spa/i,
  clinics: /hospitals?|clinics?|channel+ing|dental surgeons|laboratories - medical|ayurvedic (hospitals|physicians|health)|opticians$|medical practitioners - registered/i,
  schools: /^schools|^education|tuition|institute|universit|training (cent|institute)|academ|higher education|montessori|day care/i,
  gyms: /gymnasium$|fitness cent|yoga|sports complexes/i,
  travel: /travel agents|tour operators|travel bureaux|air travel ticket|safari tours|honeymoon|tourist guide/i,
  offices: /consultants?|accountants|attorneys|insurance agents|software developers|real estate|logistics|business process|advertising agenc|digital marketing/i,
  industry: /manufactur|factor(y|ies)|mills?$|industr/i,
};
// Suppliers to a trade are not the trade itself (except for factories).
const NOT_THE_TRADE = /equipment|suppl(y|ies)|machinery|testing|washing|buyers|animal|education - hospitality|hotel management|spare parts and service/i;

// Main towns of each district (lower case), for listings with no map point.
const TOWNS = {
  'LK-11': 'colombo,dehiwala,dehiwela,mount lavinia,moratuwa,ratmalana,nugegoda,maharagama,kotte,battaramulla,rajagiriya,kolonnawa,wellampitiya,kaduwela,malabe,athurugiriya,homagama,piliyandala,kesbewa,boralesgamuwa,kottawa,pannipitiya,padukka,hanwella,avissawella,wellawatte,bambalapitiya,kollupitiya,borella,maradana,pettah,kotahena,grandpass,dematagoda,narahenpita,kirulapone,thalawathugoda,kohuwala,kalubowila,gangodawila,nawala,angoda,mulleriyawa,pelawatte,mirihana,delkanda,talangama,thalangama,koswatte,hokandara',
  'LK-12': 'gampaha,negombo,wattala,ja-ela,ja ela,jaela,kadawatha,kiribathgoda,kelaniya,ragama,minuwangoda,divulapitiya,mirigama,nittambuwa,veyangoda,katunayake,seeduwa,kandana,peliyagoda,mahara,biyagama,delgoda,ganemulla,kochchikade,dompe,hendala,enderamulla,makola,yakkala,weliweriya,pugoda,kirindiwela,hunupitiya,welisara,kapuwatta',
  'LK-13': 'kalutara,panadura,horana,beruwala,aluthgama,matugama,bandaragama,wadduwa,ingiriya,bulathsinhala,agalawatta,payagala,maggona,dharga town,moragahahena,keselwatta,millaniya,pokunuwita',
  'LK-21': 'kandy,peradeniya,katugastota,gampola,nawalapitiya,digana,kundasale,akurana,kadugannawa,pilimathalawa,gelioya,wattegama,galagedara,pallekele,tennekumbura,ampitiya,menikhinna,teldeniya,hunnasgiriya,kengalla,pujapitiya,madawala',
  'LK-22': 'matale,dambulla,galewela,ukuwela,rattota,naula,sigiriya,palapathwela',
  'LK-23': 'nuwara eliya,nuwaraeliya,hatton,talawakele,nanu oya,ginigathhena,maskeliya,kotagala,ragala,walapane,hanguranketha,ramboda,bogawantalawa',
  'LK-31': 'galle,hikkaduwa,ambalangoda,elpitiya,karapitiya,baddegama,koggala,habaraduwa,unawatuna,bentota,balapitiya,induruwa,ahangama,ahungalla,kosgoda,batapola,imaduwa,neluwa,udugama,yakkalamulla,poddala,akmeemana,rathgama,boossa',
  'LK-32': 'matara,weligama,akuressa,dikwella,hakmana,deniyaya,kamburupitiya,mirissa,devinuwara,dondra,kekanadura,thihagoda,morawaka,kotapola,pitabeddara',
  'LK-33': 'hambantota,tangalle,tangalla,ambalantota,tissamaharama,beliatta,weeraketiya,walasmulla,sooriyawewa,middeniya,kirinda,angunakolapelessa',
  'LK-41': 'jaffna,chavakachcheri,point pedro,nallur,kopay,chunnakam,kankesanthurai,valvettithurai,karainagar,manipay,tellippalai,kodikamam,nelliady',
  'LK-42': 'kilinochchi,paranthan,pallai,poonakary',
  'LK-43': 'mannar,murunkan,madhu,pesalai,talaimannar',
  'LK-44': 'vavuniya,cheddikulam,nedunkeni',
  'LK-45': 'mullaitivu,puthukudiyiruppu,oddusuddan,mankulam',
  'LK-51': 'batticaloa,kattankudy,kattankudi,eravur,valaichenai,chenkalady,kaluwanchikudy,oddamavadi',
  'LK-52': 'ampara,kalmunai,sainthamaruthu,akkaraipattu,sammanthurai,pottuvil,arugam bay,dehiattakandiya,uhana,nintavur,addalaichenai,maruthamunai',
  'LK-53': 'trincomalee,kinniya,kantale,kantalai,mutur,nilaveli,uppuveli,china bay,kuchchaveli',
  'LK-61': 'kurunegala,kuliyapitiya,pannala,narammala,wariyapola,nikaweratiya,polgahawela,alawwa,mawathagama,giriulla,hettipola,ibbagamuwa,melsiripura,galgamuwa,maho,bingiriya,dambadeniya,pothuhera,rideegama',
  'LK-62': 'puttalam,chilaw,wennappuwa,marawila,nattandiya,dankotuwa,kalpitiya,anamaduwa,madampe,mundel,nainamadama,mahawewa,arachchikattuwa',
  'LK-71': 'anuradhapura,kekirawa,medawachchiya,madawachchiya,tambuttegama,thambuttegama,eppawala,galenbindunuwewa,mihintale,nochchiyagama,kebithigollewa,habarana,horowpothana',
  'LK-72': 'polonnaruwa,kaduruwela,hingurakgoda,medirigiriya,minneriya,giritale,aralaganwila,welikanda,manampitiya',
  'LK-81': 'badulla,bandarawela,haputale,welimada,mahiyanganaya,ella,passara,hali ela,diyatalawa,lunugala,girandurukotte',
  'LK-82': 'monaragala,moneragala,wellawaya,bibile,buttala,siyambalanduwa,kataragama,medagama,thanamalwila',
  'LK-91': 'ratnapura,balangoda,embilipitiya,pelmadulla,eheliyagoda,kuruwita,kahawatta,rakwana,godakawela,kalawana,opanayaka,kiriella,nivithigala',
  'LK-92': 'kegalle,mawanella,warakapola,rambukkana,kitulgala,kithulgala,yatiyantota,ruwanwella,deraniyagala,dehiowita,aranayake,galigamuwa,hemmathagama,bulathkohupitiya',
};
const TOWN_RE = Object.entries(TOWNS).flatMap(([d, list]) => list.split(',').map((t) => [d, t, new RegExp(`(^|[^a-z])${t.replace(/[- ]/g, '[- ]?')}(?![a-z])`, 'g')]));
// Landline area codes that belong to one district only.
const AREA_CODES = { '011': 'LK-11', '036': 'LK-11', '033': 'LK-12', '031': 'LK-12', '034': 'LK-13', '038': 'LK-13', '081': 'LK-21', '054': 'LK-21', '066': 'LK-22', '052': 'LK-23', '051': 'LK-23',
  '091': 'LK-31', '041': 'LK-32', '047': 'LK-33', '023': 'LK-43', '024': 'LK-44', '065': 'LK-51', '063': 'LK-52', '067': 'LK-52', '026': 'LK-53', '037': 'LK-61', '032': 'LK-62',
  '025': 'LK-71', '027': 'LK-72', '057': 'LK-81', '045': 'LK-91', '035': 'LK-92' };

const numbers = (s) => String(s || '').split(/[,;/]/).map((n) => n.replace(/\D/g, '').replace(/^94(?=\d{9}$)/, '0')).filter((n) => n.length === 10);

/** Where a listing is: { district, town }. District from the map point, else the last town named in the address, else the landline area code. */
export function placeOfListing(x) {
  const addr = String(x.address || '').toLowerCase().replace(/\s+/g, ' ');
  let best = null; let town = null; let at = -1;
  for (const [d, t, re] of TOWN_RE) for (const m of addr.matchAll(re)) if (m.index > at) { at = m.index; best = d; town = t; }
  town = town && town.replace(/(^|[ -])\p{L}/gu, (c) => c.toUpperCase());
  const lat = Number(x.mapsLat); const lon = Number(x.mapsLng);
  if (lat && lon && lat > 5.5 && lat < 10.2 && lon > 79.3 && lon < 82.2) { const d = districtOf(lon, lat); if (d) return { district: d, town: best === d ? town : null }; }
  if (best) return { district: best, town };
  for (const n of numbers(x.telephone)) if (AREA_CODES[n.slice(0, 3)]) return { district: AREA_CODES[n.slice(0, 3)], town: null };
  return { district: null, town: null };
}

async function get(path, params) {
  const u = new URL(`${RAINBOW_API()}${path}`);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  let res;
  try { res = await http.fetch(u.href, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(30000) }); }
  catch (e) { throw new Error(`Rainbow Pages did not answer (${e.message}). It is tried again later.`); }
  if (res.status === 429 || res.status >= 500) throw new Error(`Rainbow Pages is busy (${res.status}). It is tried again later.`);
  if (!res.ok) throw new Error(`Rainbow Pages error ${res.status}`);
  const j = await res.json();
  return j?.data ?? j;
}

let cats = null; // { at, list: [{ slug, name }] }
export const resetCache = () => { cats = null; };
export async function rainbowCategories() {
  if (cats && Date.now() - cats.at < 24 * 3600000) return cats.list;
  const groups = await get('/Public/Categories');
  const seen = new Map();
  for (const g of Array.isArray(groups) ? groups : []) for (const c of g.categories || []) if (c?.slug && !seen.has(c.slug)) seen.set(c.slug, String(c.name || c.slug).replace(/\s+/g, ' ').trim());
  if (!seen.size) throw new Error('Rainbow Pages sent no categories');
  cats = { at: Date.now(), list: [...seen].map(([slug, name]) => ({ slug, name })) };
  return cats.list;
}

const wordsOf = (k) => String(k || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3).slice(0, 6);
const stem = (w) => w.replace(/(ies|es|s)$/, '');
/** What to read for a search: Rainbow Pages category slugs, and for your own words also their keyword search. */
export async function plan({ category, keyword, area }) {
  const list = await rainbowCategories();
  if (category === 'custom') {
    const words = wordsOf(keyword).map(stem);
    const slugs = words.length ? list.filter((c) => words.every((w) => c.name.toLowerCase().includes(w))).map((c) => c.slug).slice(0, 15) : [];
    return [...slugs.map((slug) => ({ slug })), ...(String(keyword || '').trim() ? [{ q: String(keyword).trim().slice(0, 100) }] : [])];
  }
  const re = TYPES[category]; if (!re) return [];
  // A category named after a town ("Hotel - Galle") is read only for that town's district.
  const elsewhere = (name) => area && area !== 'LK' && TOWN_RE.some(([d, , r]) => d !== area && new RegExp(r.source).test(name.toLowerCase()));
  return list.filter((c) => re.test(c.name) && (category === 'industry' || !NOT_THE_TRADE.test(c.name)) && !elsewhere(c.name)).map((c) => ({ slug: c.slug }));
}

/** A Rainbow Pages listing → a Lead finder business. */
export function fromRainbow(x, kindOf = {}) {
  const clip = (s, n) => (s === undefined || s === null || s === '' ? null : String(s).trim().replace(/\s+/g, ' ').slice(0, n) || null);
  const nums = [...new Set([...numbers(x.whatsAppNumber), ...numbers(x.telephone)])].sort((a, b) => Number(b.startsWith('07')) - Number(a.startsWith('07'))); // mobile first: WhatsApp / SMS
  const found = `https://rainbowpages.lk/business/${encodeURIComponent(x.slug || x.id)}`;
  const emails = String(x.email || '').toLowerCase().split(/[\s,;/]+/).filter((e) => /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e));
  const { district, town } = placeOfListing(x);
  return {
    source: 'rainbow', source_ref: String(x.id), name: clip(x.title, 200), kind: clip(kindOf[x.categorySlug] || x.allCategoryNames?.[0], 100),
    address: clip(x.address, 300), city: clip(x.locationName || town, 100), district, phone: clip(nums.slice(0, 3).join(', '), 50), website: x.website || null,
    emails: [...new Set(emails)].map((email) => ({ email, found_on: found })), socials: [],
  };
}

/**
 * One step: reads up to PAGES_PER_STEP pages, from where the last step stopped (st = { parts, i, page, requests }).
 * Returns { items, state, done }. items are already narrowed to the district and to the words.
 */
export async function step(s, st = {}) {
  const state = { parts: st.parts, i: st.i || 0, page: st.page || 1, requests: st.requests || 0 };
  if (!state.parts) { state.parts = await plan(s); state.requests++; }
  const kindOf = Object.fromEntries((await rainbowCategories()).map((c) => [c.slug, c.name]));
  const words = s.category === 'custom' ? [] : wordsOf(s.keyword).map(stem);
  const items = []; const seen = new Set();
  for (let n = 0; n < PAGES_PER_STEP && state.i < state.parts.length && state.requests < MAX_REQUESTS; n++) {
    const part = state.parts[state.i];
    if (n) await http.wait(400);
    const d = await get('/Public/Listings', { ...(part.slug ? { categorySlug: part.slug } : { q: part.q }), page: state.page, pageSize: PAGE });
    state.requests++;
    const list = d?.items || [];
    for (const x of list) {
      if (!x?.id || seen.has(x.id)) continue; seen.add(x.id);
      const b = fromRainbow(x, kindOf);
      if (s.area !== 'LK' && b.district !== s.area) continue;
      if (words.length) { const hay = `${x.title} ${(x.allCategoryNames || []).join(' ')} ${(x.tags || []).join(' ')}`.toLowerCase(); if (!words.some((w) => hay.includes(w))) continue; }
      items.push(b);
    }
    // Their keyword search can send a short page in the middle: go by the page count it gives.
    const pages = Number(d?.totalPages) || 0;
    if (state.page < pages && (part.slug ? list.length === PAGE : state.page < 10)) state.page++;
    else { state.i++; state.page = 1; }
  }
  return { items, state, done: state.i >= state.parts.length || state.requests >= MAX_REQUESTS };
}
