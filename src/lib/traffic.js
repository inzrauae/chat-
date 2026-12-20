/**
 * Traffic source of a website visit: where the visitor came from.
 * Reads, in order: ad click IDs (gclid, fbclid…), UTM tags, then the referrer's domain.
 *
 * Sources: organic (search engines), ai (ChatGPT, Gemini, Perplexity and other AI assistants), google_ads, meta_ads (Facebook / Instagram ads), social (unpaid social media),
 * other_ads (Bing, TikTok, LinkedIn… ads), email, referral (other websites), direct (typed in, bookmark, app with no referrer).
 */
export const SOURCES = ['organic', 'ai', 'meta_ads', 'google_ads', 'social', 'other_ads', 'email', 'referral', 'direct'];
// 'bot' is also stored on visitors (search engines, ad checkers…): never counted as traffic or shown as live visitors.

const SEARCH = [/(^|\.)google\.[a-z.]+$/, /(^|\.)bing\.com$/, /(^|\.)yahoo\.[a-z.]+$/, /(^|\.)duckduckgo\.com$/, /(^|\.)yandex\.[a-z.]+$/, /(^|\.)baidu\.com$/,
  /(^|\.)ecosia\.org$/, /(^|\.)search\.brave\.com$/, /(^|\.)startpage\.com$/, /(^|\.)naver\.com$/, /(^|\.)qwant\.com$/, /(^|\.)ask\.com$/, /(^|\.)aol\.com$/,
  /(^|\.)com\.google\.android\.googlequicksearchbox$/];
// AI assistants (generative engines): their websites and Android apps, and the names they or the site owner put in utm_source (ChatGPT adds utm_source=chatgpt.com).
// Google's AI Overviews and AI Mode open links from google.com like any other result, so those visits can only be counted as organic.
const AI = [['ChatGPT', /(^|\.)(chatgpt\.com|chat\.openai\.com|com\.openai\.chatgpt)$/, /^(chatgpt|openai)$/], ['Gemini', /(^|\.)((gemini|bard)\.google\.com|com\.google\.android\.apps\.bard)$/, /^(google-?)?gemini$/],
  ['Perplexity', /(^|\.)(perplexity\.ai|ai\.perplexity\.app\.android)$/, /^perplexity$/], ['Claude', /(^|\.)(claude\.ai|com\.anthropic\.claude)$/, /^claude$/],
  ['Copilot', /(^|\.)(copilot\.microsoft\.com|copilot\.com|com\.microsoft\.copilot)$/, /^copilot$/], ['Meta AI', /(^|\.)meta\.ai$/, /^meta-?ai$/], ['Grok', /(^|\.)(grok\.com|ai\.x\.grok)$/, /^grok$/],
  ['DeepSeek', /(^|\.)(deepseek\.com|com\.deepseek\.chat)$/, /^deepseek$/], ['Mistral', /(^|\.)chat\.mistral\.ai$/, /^mistral$/], ['You.com', /(^|\.)you\.com$/, /^you\.com$/], ['Poe', /(^|\.)poe\.com$/, /^poe$/],
  ['Kimi', /(^|\.)(kimi\.com|kimi\.moonshot\.cn)$/, /^kimi$/], ['Qwen', /(^|\.)chat\.qwen\.ai$/, /^qwen$/], ['Duck.ai', /(^|\.)duck\.ai$/, /^duck\.ai$/]];
/** The AI assistant behind a referring domain or a utm_source ("chatgpt.com" → "ChatGPT"), or null. */
export const aiName = (s) => { const v = String(s || '').trim().toLowerCase().replace(/^www\./, ''); return v ? AI.find(([, site, name]) => site.test(v) || name.test(v))?.[0] || null : null; };
const SOCIAL = { facebook: /(^|\.)(facebook\.com|fb\.com|fb\.me|messenger\.com|com\.facebook\.(katana|orca|lite))$/, instagram: /(^|\.)(instagram\.com|com\.instagram\.android)$/,
  whatsapp: /(^|\.)(whatsapp\.com|wa\.me|com\.whatsapp|wl\.co)$/, youtube: /(^|\.)(youtube\.com|youtu\.be|com\.google\.android\.youtube)$/, tiktok: /(^|\.)(tiktok\.com|com\.zhiliaoapp\.musically|com\.ss\.android\.ugc\.trill)$/, linkedin: /(^|\.)(linkedin\.com|lnkd\.in|com\.linkedin\.android)$/,
  x: /(^|\.)(twitter\.com|x\.com|t\.co|com\.twitter\.android)$/, pinterest: /(^|\.)(pinterest\.[a-z.]+|pin\.it|com\.pinterest)$/, reddit: /(^|\.)reddit\.com$/, telegram: /(^|\.)(t\.me|telegram\.org|org\.telegram\.messenger)$/,
  snapchat: /(^|\.)snapchat\.com$/, threads: /(^|\.)threads\.net$/, viber: /(^|\.)viber\.com$/ };
const GOOGLE_ADS_HOSTS = /(^|\.)(googleadservices\.com|doubleclick\.net|googlesyndication\.com|syndicatedsearch\.goog)$/;
const MAIL_HOSTS = /(^|\.)(mail\.google\.com|outlook\.live\.com|outlook\.office(365)?\.com|mail\.yahoo\.com|mail\.proton\.me|com\.google\.android\.gm)$/;
const PAID = /^(cpc|ppc|paid|paidsocial|paid_social|paid-social|paidsearch|paid_search|display|cpm|ads?|banner|sponsored|retargeting)$/i;
const META_NAMES = /^(facebook|fb|instagram|ig|meta|messenger|an|audience_network)$/i;
const SOCIAL_MEDIUM = /^(social|social-network|social-media|sm|social network|social media|organic_social)$/i;

const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };
const params = (u) => { try { return new URL(u).searchParams; } catch { return new URLSearchParams(); } };
const socialName = (h) => Object.keys(SOCIAL).find((k) => SOCIAL[k].test(h)) || null;
const cut = (s, n = 200) => (s ? String(s).slice(0, n) : null);

/** Search engines, ad checkers, SEO tools and other robots that load pages (and the chat widget) without a person behind them. */
const BOT = /(?<!cu)bot[\/\-;+_ )]|bot$|crawl|spider|slurp|headless|lighthouse|pagespeed|python-|python\/|curl\/|wget|java\/|go-http|okhttp|axios\/|node-fetch|facebookexternalhit|facebookcatalog|preview|mediapartners|adsbot|google-inspectiontool|google-read-aloud|bytespider|petalbot|yandex|ahrefs|semrush|mj12|dotbot|gptbot|claudebot|perplexitybot|applebot|bingpreview|phantomjs|selenium|puppeteer|playwright/i;
export const isBot = (ua) => !!ua && BOT.test(ua);

/** A page on a developer's own computer or office network (localhost, 192.168.x.x…): a test copy of the website, not a real visitor. */
export const isLocalUrl = (u) => { let h; try { const x = new URL(u); if (x.protocol === 'file:') return true; h = x.hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return false; }
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.test') || h === '0.0.0.0' || h === '::1'
    || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h); };

/** In-app browsers: a link opened inside the Facebook, Instagram, TikTok… app hides the referrer, but the app names itself. */
const IN_APP = [['facebook', /FBAN|FBAV|FB_IAB|FBIOS|\[FB/], ['instagram', /Instagram/], ['tiktok', /TikTok|musical_ly|BytedanceWebview|ByteLocale/i], ['whatsapp', /WhatsApp/i],
  ['linkedin', /LinkedInApp/i], ['snapchat', /Snapchat/i], ['pinterest', /Pinterest/i], ['telegram', /Telegram/i], ['line', /\bLine\//], ['x', /Twitter/i]];
export const inAppSocial = (ua) => (ua ? IN_APP.find(([, re]) => re.test(ua))?.[0] || null : null);

/**
 * @param {{ url?: string, referrer?: string, userAgent?: string }} visit  landing page URL (with its query string), document.referrer and the browser's user agent
 * @returns {{ source: string, detail: string|null, campaign: string|null, term: string|null, internal: boolean }}
 *   `internal` = the referrer is the same website and nothing else marks the visit: not a new entry, keep the previous source.
 */
export function classifySource({ url, referrer, userAgent } = {}) {
  const q = params(url);
  const utmSource = (q.get('utm_source') || '').trim(); const utmMedium = (q.get('utm_medium') || '').trim();
  const campaign = cut(q.get('utm_campaign') || q.get('campaign') || null);
  const term = cut(q.get('utm_term') || q.get('keyword') || null); // the ad keyword (Google Ads {keyword})
  const ref = host(referrer); const self = host(url);
  const out = (source, detail) => ({ source, detail: cut(detail), campaign, term, internal: false });

  // 1. Ad click IDs added automatically by the ad platforms.
  if (q.get('gclid') || q.get('gbraid') || q.get('wbraid') || q.get('gad_source') || q.get('gad_campaignid')) return out('google_ads', utmSource || 'Google Ads');
  if (q.get('msclkid')) return out('other_ads', 'Microsoft (Bing) Ads');
  if (q.get('ttclid')) return out('other_ads', 'TikTok Ads');
  if (q.get('li_fat_id')) return out('other_ads', 'LinkedIn Ads');
  if (q.get('twclid')) return out('other_ads', 'X (Twitter) Ads');

  // 2. UTM tags set by the advertiser or in shared links.
  if (utmSource || utmMedium) {
    const src = utmSource.toLowerCase(); const med = utmMedium.toLowerCase();
    if (PAID.test(med) || /ads?$/.test(src)) {
      if (/^google|adwords/.test(src)) return out('google_ads', utmSource);
      if (META_NAMES.test(src) || /^(facebook|instagram|meta)/.test(src)) return out('meta_ads', utmSource);
      return out('other_ads', utmSource || utmMedium);
    }
    if (aiName(src)) return out('ai', aiName(src));
    if (q.get('fbclid') && (META_NAMES.test(src) || !src)) return out('social', utmSource || 'facebook');
    if (/e-?mail|newsletter/.test(med) || /e-?mail|newsletter|mailchimp|brevo|sendinblue|klaviyo/.test(src)) return out('email', utmSource || 'email');
    if (SOCIAL_MEDIUM.test(med) || META_NAMES.test(src) || socialName(src) || Object.keys(SOCIAL).includes(src)) return out('social', utmSource);
    if (med === 'organic' || SEARCH.some((r) => r.test(src)) || /^(google|bing|yahoo|duckduckgo)$/.test(src)) return out('organic', utmSource);
    if (src) return out('referral', utmSource);
  }

  // 3. Facebook / Instagram add fbclid to every outgoing link (ads and normal posts alike); without UTM tags it is social.
  if (q.get('fbclid')) return out('social', socialName(ref) || 'facebook');

  // 4. The referring website. With no referrer, an in-app browser still tells which social app the link was opened in.
  if (!ref) { const app = inAppSocial(userAgent); return app ? out('social', app) : out('direct', null); }
  if (ref === self) return { source: 'direct', detail: null, campaign, term, internal: true };
  if (aiName(ref)) return out('ai', aiName(ref)); // before the search engines: gemini.google.com is not Google search
  if (GOOGLE_ADS_HOSTS.test(ref)) return out('google_ads', ref);
  if (MAIL_HOSTS.test(ref)) return out('email', ref === 'com.google.android.gm' ? 'Gmail app' : ref);
  if (SEARCH.some((r) => r.test(ref))) return out('organic', ref === 'com.google.android.googlequicksearchbox' ? 'Google app' : ref);
  const s = socialName(ref); if (s) return out('social', s);
  return out('referral', ref);
}
