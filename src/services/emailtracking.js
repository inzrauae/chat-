import { config } from '../config.js';
import { db, now } from '../db/index.js';
import { hmacHex, safeEqual } from '../lib/crypto.js';

/**
 * Opens and clicks of campaign emails. Each email carries links signed for its recipient row:
 * /e/o/<id>.<sig>.gif (a 1×1 image: opened) and /e/c/<id>.<sig>?u=<url> (a link: clicked, then sent on to the url).
 * The signature covers the url, so the link cannot send people anywhere else (no open redirect).
 * Links to the website get utm_source=email&utm_medium=email&utm_campaign=<campaign>, so the visit shows in Traffic sources.
 */
const sig = (id, extra = '') => hmacHex(config.jwtSecret, `etrack:${id}:${extra}`).slice(0, 24);
export const openUrl = (rid) => `${config.appUrl}/e/o/${rid}.${sig(rid)}.gif`;
export const clickUrl = (rid, url) => `${config.appUrl}/e/c/${rid}.${sig(rid, url)}?u=${encodeURIComponent(url)}`;
export const utmSlug = (name) => String(name || 'email').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'email';

/** The url with utm tags added (unless it already has a utm_source). */
export function withUtm(url, campaign) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.searchParams.has('utm_source')) return url;
    u.searchParams.set('utm_source', 'email'); u.searchParams.set('utm_medium', 'email'); u.searchParams.set('utm_campaign', utmSlug(campaign));
    return u.href;
  } catch { return url; }
}
const unesc = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const escAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/** The email's HTML with its links counted and the open image added. The unsubscribe link and our own links stay as they are. */
export function trackHtml(html, rid, campaign) {
  const out = String(html).replace(/(<a\b[^>]*?\bhref=")(https?:\/\/[^"]+)(")/gi, (m, a, href, b) => {
    const url = unesc(href);
    if (url.startsWith(`${config.appUrl}/unsubscribe/`) || url.startsWith(`${config.appUrl}/e/`)) return m;
    return a + escAttr(clickUrl(rid, withUtm(url, campaign))) + b;
  });
  const img = `<img src="${escAttr(openUrl(rid))}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;opacity:0" />`;
  return /<\/body\s*>/i.test(out) ? out.replace(/<\/body\s*>/i, () => `${img}</body>`) : out + img;
}
/** Plain-text version: website links get the utm tags (a visit still shows as from email). */
export const tagText = (text, campaign) => String(text).replace(/https?:\/\/[^\s<>()]+/g, (u) => (u.startsWith(`${config.appUrl}/unsubscribe/`) ? u : withUtm(u, campaign)));

const rec = (id) => db('email_campaign_recipients').where({ id }).first('id', 'opened_at');
/** The open image was loaded. */
export async function recordOpen(token) {
  const [id, s] = String(token || '').replace(/\.gif$/, '').split('.');
  if (!id || !s || !safeEqual(s, sig(id))) return false;
  const r = await rec(id); if (!r) return false;
  await db('email_campaign_recipients').where({ id }).update({ opened_at: r.opened_at || now(), open_count: db.raw('open_count + 1') });
  return true;
}
/** A link was clicked: returns where to send the person, or null when the link is not ours. A click also counts as opened. */
export async function recordClick(token, url) {
  const [id, s] = String(token || '').split('.');
  url = String(url || '');
  if (!id || !s || !/^https?:\/\//i.test(url) || !safeEqual(s, sig(id, url))) return null;
  const r = await rec(id);
  if (r) {
    const at = now();
    await db('email_campaign_recipients').where({ id }).update({ clicked_at: db.raw('coalesce(clicked_at, ?)', [at]), click_count: db.raw('click_count + 1'), last_click_url: url.slice(0, 1000),
      opened_at: r.opened_at || at, open_count: r.opened_at ? db.raw('open_count') : db.raw('open_count + 1') });
  }
  return url;
}

/** Amazon SES's report for one email (SNS notification): delivered, bounced or complained. */
export async function recordSesFeedback(orgId, n) {
  const mid = n?.mail?.messageId; if (!mid) return 0;
  const kind = n.notificationType || n.eventType; const at = now();
  const q = () => db('email_campaign_recipients').where({ org_id: orgId, ses_message_id: mid });
  if (kind === 'Delivery') return q().update({ delivered_at: n.delivery?.timestamp || at });
  if (kind === 'Bounce') {
    const b = n.bounce || {}; const first = (b.bouncedRecipients || [])[0] || {};
    const reason = String(first.diagnosticCode || [b.bounceType, b.bounceSubType].filter(Boolean).join(': ') || 'Bounced').slice(0, 500);
    return q().update({ bounced_at: b.timestamp || at, bounce_type: b.bounceType === 'Permanent' ? 'permanent' : 'temporary', bounce_reason: reason });
  }
  if (kind === 'Complaint') return q().update({ complained_at: n.complaint?.timestamp || at });
  return 0;
}

/** Counts for a set of campaigns (or one): delivered, bounced, complained, opened, clicked. */
export async function trackingCounts(campaignIds) {
  const ids = [].concat(campaignIds).filter(Boolean);
  if (!ids.length) return { delivered: 0, bounced: 0, complained: 0, opened: 0, clicked: 0 };
  const n = (col) => db.raw(`sum(case when ${col} is not null then 1 else 0 end)`);
  const [r] = await db('email_campaign_recipients').whereIn('campaign_id', ids).where({ status: 'sent' })
    .select({ delivered: n('delivered_at'), bounced: n('bounced_at'), complained: n('complained_at'), opened: n('opened_at'), clicked: n('clicked_at') });
  return Object.fromEntries(Object.entries(r || {}).map(([k, v]) => [k, Number(v || 0)]));
}
export const TRACK_COLS = ['delivered_at', 'bounced_at', 'bounce_type', 'bounce_reason', 'complained_at', 'opened_at', 'open_count', 'clicked_at', 'click_count', 'last_click_url'];
