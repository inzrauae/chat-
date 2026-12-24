import { z } from 'zod';
import { Router, validate, requireOrg, requireRole, requireFeature } from '../middleware.js';
import { db, toJson, fromJson, now } from '../../db/index.js';
import { uuid, randomString, sha256 } from '../../lib/crypto.js';
import { AppError, badRequest, notFound, forbidden } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { sendMail } from '../../lib/mailer.js';
import { config } from '../../config.js';
import { getEntitlements, assertCanAdd, serializeEntitlements, getUsage, clearCountAlerts } from '../../services/entitlements.js';
import { LIMITS } from '../../services/catalog.js';
import * as orgs from '../../services/orgs.js';
import * as chat from '../../services/chat.js';
import * as billing from '../../services/billing.js';
import { availableProviders } from '../../services/payments/index.js';
import { orgAnalytics } from '../../services/metrics.js';
import { listNotifications } from '../../services/notifications.js';
import { exportOrganization, requestDeletion, cancelDeletion } from '../../services/dataexport.js';
import * as support from '../../services/support.js';
import * as presence from '../../services/presence.js';
import { WEBHOOK_EVENTS } from '../../services/webhooks.js';
import { publicUser } from '../../services/auth.js';
import * as telegram from '../../services/telegram.js';
import * as emailSvc from '../../services/email.js';
import { hit } from '../../services/ratelimit.js';
import * as webpush from '../../services/webpush.js';
import * as mailboxes from '../../services/emailinbox.js';
import * as interests from '../../services/interests.js';
import * as adconv from '../../services/adconversions.js';
import * as meet from '../../services/googlemeet.js';
import * as erp from '../../services/erp.js';
import * as whatsapp from '../../services/whatsapp.js';
import * as wacalls from '../../services/wacalls.js';
import * as smsCampaigns from '../../services/smscampaigns.js';
import * as leadFinder from '../../services/leadfinder.js';
import * as autopilot from '../../services/leadautopilot.js';
import * as verifier from '../../services/emailverifier.js';
import * as emailCampaigns from '../../services/emailcampaigns.js';
import * as sesSvc from '../../services/ses.js';
import * as metamsg from '../../services/metamsg.js';
import * as wacampaigns from '../../services/wacampaigns.js';
import * as files from '../../services/files.js';
import * as salesauto from '../../services/salesauto.js';
import * as crm from '../../services/crm.js';
import * as followup from '../../services/followup.js';
import express from 'express';

const r = Router();
r.use('/:orgId', requireOrg);
const base = '/:orgId';

/** Cross-tenant reference guard: ids supplied by clients must belong to the same org. */
async function owned(orgId, table, id, label = table) {
  if (!id) return null;
  const row = await db(table).where({ id, org_id: orgId }).first();
  if (!row) throw badRequest(`Unknown ${label}`);
  return row;
}
const count = async (table, orgId, extra = {}) => Number((await db(table).where({ org_id: orgId, ...extra }).count({ c: '*' }).first()).c);

// ------------------------------------------------------------------ organisation

r.get(base, async (req, res) => {
  const ent = await getEntitlements(req.org.id);
  const o = req.org;
  res.json({
    organization: { id: o.id, slug: o.slug, name: o.name, country: o.country, industry: o.industry, company_size: o.company_size, timezone: o.timezone, language: o.language,
      lifecycle_status: o.lifecycle_status, is_agency: !!o.is_agency, is_internal: !!o.is_internal, parent_org_id: o.parent_org_id, default_currency: o.default_currency,
      onboarding: fromJson(o.onboarding, {}), branding: fromJson(o.branding, {}), billing_details: fromJson(o.billing_details, {}), trial_used: !!o.trial_used,
      scheduled_deletion_at: o.scheduled_deletion_at },
    membership: { role: req.member.role, department_id: req.member.department_id || null, via_agency: !!req.member.via_agency, availability: req.member.availability },
    entitlements: serializeEntitlements(ent),
  });
});

const orgPatch = z.object({ name: z.string().min(1).max(200).optional(), country: z.string().length(2).optional(), industry: z.string().max(80).optional(), company_size: z.string().max(20).optional(),
  timezone: z.string().max(64).optional(), language: z.string().max(10).optional(), default_currency: z.enum(['USD', 'LKR']).optional(),
  billing_details: z.record(z.string().max(500)).optional() });
r.patch(base, requireRole('admin'), async (req, res) => {
  const b = validate(orgPatch, req.body);
  await orgs.updateOrganization(req.org.id, b, req.user.id);
  if (b.name || b.country) await orgs.advanceOnboarding(req.org.id, 'organization', 3);
  res.json({ ok: true });
});

r.post(`${base}/onboarding`, requireRole('admin'), async (req, res) => {
  const b = validate(z.object({ step: z.string().max(40), next: z.number().int().min(1).max(10) }), req.body);
  res.json({ onboarding: await orgs.advanceOnboarding(req.org.id, b.step, b.next) });
});

r.post(`${base}/switch`, async (req, res) => {
  await db('users').where({ id: req.user.id }).update({ last_org_id: req.org.id });
  res.json({ ok: true });
});

r.get(`${base}/usage`, async (req, res) => {
  const ent = await getEntitlements(req.org.id);
  const counts = {
    max_businesses: await count('businesses', req.org.id), max_websites: await count('websites', req.org.id), max_agents: await orgs.seatCount(req.org.id),
    max_campaigns: await count('campaigns', req.org.id), max_departments: await count('departments', req.org.id), max_webhooks: await count('webhooks', req.org.id),
    max_automations: await count('automations', req.org.id), max_concurrent_visitors: presence.orgVisitorCount(req.org.id),
    max_client_workspaces: Number((await db('organizations').where({ parent_org_id: req.org.id }).whereNull('deleted_at').count({ c: '*' }).first()).c),
  };
  const items = [];
  for (const [k, def] of Object.entries(LIMITS)) {
    if (!['count', 'monthly', 'total'].includes(def.unit)) continue;
    let used = counts[k];
    if (def.metric) used = await getUsage(req.org.id, def.metric);
    if (def.scale) used = Math.round(used / def.scale);
    items.push({ key: k, label: def.label, unit: def.unit, used: used ?? 0, limit: ent.limits[k] ?? null });
  }
  res.json({ usage: items });
});

// ------------------------------------------------------------------ businesses

const businessSchema = z.object({ name: z.string().min(1).max(200), category: z.string().max(80).optional().nullable(), branding: z.record(z.any()).optional() });
r.get(`${base}/businesses`, async (req, res) => res.json({ businesses: (await db('businesses').where({ org_id: req.org.id }).orderBy('created_at')).map((b) => ({ ...b, branding: fromJson(b.branding, {}) })) }));
r.post(`${base}/businesses`, requireRole('admin'), async (req, res) => {
  const b = validate(businessSchema, req.body);
  await assertCanAdd(req.org.id, 'max_businesses', await count('businesses', req.org.id));
  const row = { id: uuid(), org_id: req.org.id, name: b.name, category: b.category || null, branding: toJson(b.branding || {}), created_at: now() };
  await db('businesses').insert(row);
  await audit({ orgId: req.org.id, actorId: req.user.id, action: 'business.created', targetType: 'business', targetId: row.id });
  res.status(201).json({ business: row });
});
r.patch(`${base}/businesses/:id`, requireRole('admin'), async (req, res) => {
  const b = validate(businessSchema.partial(), req.body);
  if (b.branding) {
    const ent = await getEntitlements(req.org.id);
    if (!ent.features.has('custom_branding') && !ent.features.has('white_label')) delete b.branding.custom_css;
    b.branding = toJson(b.branding);
  }
  const n = await db('businesses').where({ id: req.params.id, org_id: req.org.id }).update({ ...b, updated_at: now() });
  if (!n) throw notFound();
  res.json({ ok: true });
});
r.delete(`${base}/businesses/:id`, requireRole('owner'), async (req, res) => {
  if (await count('businesses', req.org.id) <= 1) throw badRequest('A workspace needs at least one business.');
  const n = await db('businesses').where({ id: req.params.id, org_id: req.org.id }).delete();
  if (!n) throw notFound();
  await clearCountAlerts(req.org.id, 'max_businesses');
  res.json({ ok: true });
});

// ------------------------------------------------------------------ websites & widget

const websiteSchema = z.object({ business_id: z.string().optional(), name: z.string().min(1).max(200), url: z.string().url().max(500).optional().or(z.literal('')),
  platform: z.enum(['custom', 'wordpress', 'woocommerce', 'shopify', 'wix', 'squarespace', 'webflow', 'gtm', 'other']).optional(), category: z.string().max(80).optional(),
  department_id: z.string().nullable().optional(), allowed_origins: z.array(z.string().max(255)).max(20).optional() });
const serializeWebsite = (w) => ({ ...w, widget_config: { ...chat.DEFAULT_WIDGET, ...fromJson(w.widget_config, {}) }, allowed_origins: fromJson(w.allowed_origins, []), is_active: !!w.is_active,
  installed: !!w.installed_at, snippet: snippet(w) });
const snippet = (w) => `<!-- ${'Applantics LiveChat'} -->\n<script async src="${config.appUrl}/widget.js" data-key="${w.widget_key}"></script>`;

r.get(`${base}/websites`, async (req, res) => res.json({ websites: (await db('websites').where({ org_id: req.org.id }).orderBy('created_at')).map(serializeWebsite) }));
r.get(`${base}/websites/:id`, async (req, res) => {
  const w = await owned(req.org.id, 'websites', req.params.id, 'website');
  res.json({ website: serializeWebsite(w) });
});
r.post(`${base}/websites`, requireRole('admin'), async (req, res) => {
  const b = validate(websiteSchema, req.body);
  await assertCanAdd(req.org.id, 'max_websites', await count('websites', req.org.id));
  const business = b.business_id ? await owned(req.org.id, 'businesses', b.business_id, 'business') : await db('businesses').where({ org_id: req.org.id }).orderBy('created_at').first();
  if (!business) throw badRequest('Create a business first');
  if (b.department_id) await owned(req.org.id, 'departments', b.department_id, 'department');
  let origins = b.allowed_origins;
  if (!origins && b.url) { try { origins = [new URL(b.url).hostname.replace(/^www\./, '')]; } catch { origins = []; } }
  const row = { id: uuid(), org_id: req.org.id, business_id: business.id, department_id: b.department_id || null, name: b.name, url: b.url || null, platform: b.platform || 'custom',
    category: b.category || null, widget_key: orgs.newWidgetKey(), widget_config: toJson({}), allowed_origins: toJson([]), created_at: now() };
  void origins; // origins are only enforced once the customer opts in (avoids breaking staging/preview domains)
  await db('websites').insert(row);
  await orgs.advanceOnboarding(req.org.id, 'website', 4);
  await audit({ orgId: req.org.id, actorId: req.user.id, action: 'website.created', targetType: 'website', targetId: row.id });
  res.status(201).json({ website: serializeWebsite(row) });
});
r.patch(`${base}/websites/:id`, requireRole('admin'), async (req, res) => {
  const w = await owned(req.org.id, 'websites', req.params.id, 'website');
  const b = validate(websiteSchema.partial().extend({ is_active: z.boolean().optional() }), req.body);
  if (b.business_id) await owned(req.org.id, 'businesses', b.business_id, 'business');
  if (b.department_id) await owned(req.org.id, 'departments', b.department_id, 'department');
  const upd = { ...b, updated_at: now() };
  if (b.allowed_origins) upd.allowed_origins = toJson(b.allowed_origins);
  await db('websites').where({ id: w.id }).update(upd);
  res.json({ website: serializeWebsite(await db('websites').where({ id: w.id }).first()) });
});
r.put(`${base}/websites/:id/widget`, requireRole('admin'), async (req, res) => {
  const w = await owned(req.org.id, 'websites', req.params.id, 'website');
  const b = validate(z.object({ brand_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(), position: z.enum(['left', 'right']).optional(), welcome_message: z.string().max(500).optional(),
    offline_message: z.string().max(500).optional(), agent_name: z.string().max(100).optional(), agent_avatar_url: z.string().max(500).optional(), logo_url: z.string().max(500).optional(),
    title: z.string().max(100).optional(), require_email_offline: z.boolean().optional(), show_agent_avatars: z.boolean().optional(), launcher_text: z.string().max(40).optional(),
    mobile_enabled: z.boolean().optional(), prechat_form: z.boolean().optional(), color_mode: z.enum(['auto', 'custom']).optional(),
    online_badge: z.string().max(12).optional(), online_text: z.string().max(60).optional(), show_teaser: z.boolean().optional(),
    whatsapp_fallback: z.boolean().optional(), whatsapp_number: z.string().max(30).regex(/^[+\d\s()-]*$/, 'Enter a phone number like 0772718001 or +94772718001').optional(),
    whatsapp_message: z.string().max(300).optional(),
    auto_reply_on: z.boolean().optional(), auto_reply_words: z.string().max(1000).optional(), auto_reply_message: z.string().max(3000).optional(),
    wa_language_buttons: z.boolean().optional(), email_keywords: z.string().max(2000).optional(), auto_reply_message_si: z.string().max(3000).optional(), auto_reply_message_ta: z.string().max(3000).optional(),
    followup_on: z.boolean().optional(), followup_hours: z.coerce.number().int().min(1).max(20).optional(), followup_message: z.string().max(1000).optional(),
    followup_message_si: z.string().max(1000).optional(), followup_message_ta: z.string().max(1000).optional(),
    calloffer_on: z.boolean().optional(), calloffer_minutes: z.coerce.number().int().min(5).max(1200).optional(), calloffer_message: z.string().max(1000).optional(),
    calloffer_message_si: z.string().max(1000).optional(), calloffer_message_ta: z.string().max(1000).optional(),
    followup2_minutes: z.coerce.number().int().min(5).max(1200).optional(), followup3_minutes: z.coerce.number().int().min(5).max(1200).optional(),
    followup4_minutes: z.coerce.number().int().min(5).max(1200).optional(), followup_calls: z.boolean().optional(),
    ...Object.fromEntries(['followup2_message', 'followup3_message', 'followup4_message'].flatMap((k) => ['', '_si', '_ta'].map((l) => [`${k}${l}`, z.string().max(2000).optional()]))),
    wa_form_on: z.boolean().optional(), wa_form_kind: z.enum(['lead', 'call']).optional(),
    ...Object.fromEntries(['', '2', '3', '4'].map((n) => [`followup${n}_call_form`, z.boolean().optional()])), ...Object.fromEntries(['form_after_message', 'form_call_message'].flatMap((k) => ['', '_si', '_ta'].map((l) => [`${k}${l}`, z.string().max(1000).optional()]))) }), req.body);
  await db('websites').where({ id: w.id }).update({ widget_config: toJson({ ...fromJson(w.widget_config, {}), ...b }), updated_at: now() });
  await orgs.advanceOnboarding(req.org.id, 'widget', 5);
  res.json({ website: serializeWebsite(await db('websites').where({ id: w.id }).first()) });
});
r.post(`${base}/websites/:id/rotate-key`, requireRole('admin'), async (req, res) => {
  const w = await owned(req.org.id, 'websites', req.params.id, 'website');
  await db('websites').where({ id: w.id }).update({ widget_key: orgs.newWidgetKey(), installed_at: null });
  await audit({ orgId: req.org.id, actorId: req.user.id, action: 'website.key_rotated', targetType: 'website', targetId: w.id });
  res.json({ website: serializeWebsite(await db('websites').where({ id: w.id }).first()) });
});
r.delete(`${base}/websites/:id`, requireRole('admin'), async (req, res) => {
  await owned(req.org.id, 'websites', req.params.id, 'website');
  await db('websites').where({ id: req.params.id, org_id: req.org.id }).delete();
  await clearCountAlerts(req.org.id, 'max_websites');
  res.json({ ok: true });
});

/** Installation instructions for each platform. */
r.get(`${base}/websites/:id/install`, async (req, res) => {
  const w = await owned(req.org.id, 'websites', req.params.id, 'website');
  const s = snippet(w);
  res.json({
    snippet: s, widget_key: w.widget_key,
    methods: {
      javascript: { title: 'JavaScript snippet', steps: ['Copy the snippet below.', 'Paste it just before the closing </body> tag on every page of your website.', 'Publish your site, then click "Verify installation".'] },
      wordpress: { title: 'WordPress', steps: ['Go to Appearance → Theme File Editor (or use a header/footer plugin such as "WPCode").', 'Paste the snippet into the footer section (before </body>).', 'Save, then verify installation.'], plugin_snippet: `<?php\n/* Plugin Name: Applantics LiveChat */\nadd_action('wp_footer', function () {\n  echo '<script async src="${config.appUrl}/widget.js" data-key="${w.widget_key}"></script>';\n});` },
      woocommerce: { title: 'WooCommerce', steps: ['Install the snippet as for WordPress — the widget works on all WooCommerce pages.', 'Optionally pass the customer email with window.ApplanticsChat.identify({ email }) on the account page.'] },
      shopify: { title: 'Shopify', steps: ['In Shopify admin open Online Store → Themes → Edit code.', 'Open layout/theme.liquid and paste the snippet just above </body>.', 'Save and verify installation.'] },
      gtm: { title: 'Google Tag Manager', steps: ['Create a new tag of type "Custom HTML".', 'Paste the snippet and set the trigger to "All Pages".', 'Submit and publish your container, then verify installation.'] },
    },
  });
});

/** Verifies installation: (1) the widget has phoned home, or (2) the snippet is present in the homepage HTML. */
r.post(`${base}/websites/:id/verify`, async (req, res) => {
  const w = await owned(req.org.id, 'websites', req.params.id, 'website');
  let found_in_html = null;
  if (!w.installed_at && w.url && !config.isTest) {
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 6000);
      const html = await (await fetch(w.url, { signal: ctl.signal, headers: { 'user-agent': 'ApplanticsInstallCheck/1.0' } })).text();
      clearTimeout(t);
      found_in_html = html.includes(w.widget_key);
    } catch { found_in_html = false; }
  }
  const installed = !!w.installed_at;
  if (installed || found_in_html) await orgs.advanceOnboarding(req.org.id, 'installation', 7);
  res.json({ installed, communicating: installed, last_seen_at: w.last_seen_at, found_in_html,
    message: installed ? 'The widget is installed and communicating with our servers.' : found_in_html ? 'The snippet was found on your homepage. Open your website once to complete verification.' : 'We have not detected the widget yet. Check that the snippet is on your live site and open a page.' });
});

r.post(`${base}/websites/:id/send-instructions`, requireRole('admin'), async (req, res) => {
  const w = await owned(req.org.id, 'websites', req.params.id, 'website');
  const b = validate(z.object({ email: z.string().email(), note: z.string().max(1000).optional() }), req.body);
  await sendMail({ to: b.email, subject: `Please install the live chat widget on ${w.name}`,
    text: `${req.user.name} asked you to install live chat on ${w.url || w.name}.\n\n${b.note ? `${b.note}\n\n` : ''}Add this snippet before </body> on every page:\n\n${snippet(w)}\n\nGuides for WordPress, Shopify and Google Tag Manager: ${config.appUrl}/docs/installation` });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ departments

r.get(`${base}/departments`, async (req, res) => res.json({ departments: await db('departments').where({ org_id: req.org.id }).orderBy('name') }));
r.post(`${base}/departments`, requireRole('admin'), async (req, res) => {
  const b = validate(z.object({ name: z.string().min(1).max(100), description: z.string().max(500).optional() }), req.body);
  await assertCanAdd(req.org.id, 'max_departments', await count('departments', req.org.id));
  const row = { id: uuid(), org_id: req.org.id, ...b, created_at: now() };
  await db('departments').insert(row);
  res.status(201).json({ department: row });
});
r.patch(`${base}/departments/:id`, requireRole('admin'), async (req, res) => {
  const b = validate(z.object({ name: z.string().min(1).max(100).optional(), description: z.string().max(500).optional() }), req.body);
  if (!await db('departments').where({ id: req.params.id, org_id: req.org.id }).update(b)) throw notFound();
  res.json({ ok: true });
});
r.delete(`${base}/departments/:id`, requireRole('admin'), async (req, res) => {
  if (!await db('departments').where({ id: req.params.id, org_id: req.org.id }).delete()) throw notFound();
  res.json({ ok: true });
});

// ------------------------------------------------------------------ team

r.get(`${base}/team`, async (req, res) => {
  const members = await db('memberships as m').join('users as u', 'u.id', 'm.user_id').where('m.org_id', req.org.id)
    .select('m.id', 'm.user_id', 'm.role', 'm.department_id', 'm.status', 'm.availability', 'm.max_concurrent_chats', 'u.name', 'u.email', 'u.avatar_url');
  const online = new Set(presence.onlineAgentIds(req.org.id));
  const invites = ['owner', 'admin', 'manager'].includes(req.member.role) ? await db('invitations').where({ org_id: req.org.id }).whereNull('accepted_at').whereNull('revoked_at').where('expires_at', '>', now()).select('id', 'email', 'role', 'department_id', 'expires_at') : [];
  res.json({ members: members.map((m) => ({ ...m, online: online.has(m.user_id) })), invitations: invites });
});
r.post(`${base}/invitations`, requireRole('admin'), async (req, res) => {
  const b = validate(z.object({ email: z.string().email(), role: z.enum(['admin', 'manager', 'agent']), department_id: z.string().optional().nullable() }), req.body);
  if (b.department_id) await owned(req.org.id, 'departments', b.department_id, 'department');
  const inv = await orgs.inviteMember(req.org.id, b, req.user);
  await orgs.advanceOnboarding(req.org.id, 'team', 8);
  res.status(201).json({ invitation: { id: inv.id, email: b.email, role: b.role }, ...(config.isTest ? { token: inv.token } : {}) });
});
r.delete(`${base}/invitations/:id`, requireRole('admin'), async (req, res) => {
  if (!await db('invitations').where({ id: req.params.id, org_id: req.org.id }).update({ revoked_at: now() })) throw notFound();
  res.json({ ok: true });
});
r.patch(`${base}/team/:membershipId`, async (req, res) => {
  const m = await db('memberships').where({ id: req.params.membershipId, org_id: req.org.id }).first();
  if (!m) throw notFound();
  const b = validate(z.object({ role: z.enum(['admin', 'manager', 'agent']).optional(), department_id: z.string().nullable().optional(), availability: z.enum(['online', 'away', 'offline']).optional(),
    max_concurrent_chats: z.number().int().min(1).max(50).optional(), status: z.enum(['active', 'disabled']).optional() }), req.body);
  const self = m.user_id === req.user.id;
  const isAdmin = orgs.ROLE_RANK[req.member.role] >= orgs.ROLE_RANK.admin;
  if (!isAdmin && (!self || b.role || b.status || b.department_id !== undefined)) throw forbidden();
  if (m.role === 'owner' && (b.role || b.status)) throw forbidden('The owner role cannot be changed here.');
  if (b.department_id) await owned(req.org.id, 'departments', b.department_id, 'department');
  await db('memberships').where({ id: m.id }).update({ ...b, updated_at: now() });
  if (b.role) await audit({ orgId: req.org.id, actorId: req.user.id, action: 'member.role_changed', targetType: 'membership', targetId: m.id, meta: { role: b.role } });
  res.json({ ok: true });
});
r.delete(`${base}/team/:membershipId`, requireRole('admin'), async (req, res) => {
  const m = await db('memberships').where({ id: req.params.membershipId, org_id: req.org.id }).first();
  if (!m) throw notFound();
  if (m.role === 'owner') throw forbidden('The owner cannot be removed.');
  await db('memberships').where({ id: m.id }).delete();
  await db('conversations').where({ org_id: req.org.id, assigned_user_id: m.user_id }).whereNot('status', 'closed').update({ assigned_user_id: null });
  await clearCountAlerts(req.org.id, 'max_agents');
  await audit({ orgId: req.org.id, actorId: req.user.id, action: 'member.removed', targetType: 'membership', targetId: m.id });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ shared inbox

r.get(`${base}/conversations`, async (req, res) => {
  const q = chat.conversationScope(db('conversations as c'), req.org.id, { ...req.member, user_id: req.user.id })
    .leftJoin('visitors as v', 'v.id', 'c.visitor_id').leftJoin('websites as w', 'w.id', 'c.website_id').leftJoin('users as u', 'u.id', 'c.assigned_user_id')
    .leftJoin('telegram_assignments as ta', 'ta.conversation_id', 'c.id')
    .select('c.*', 'v.name as visitor_name', 'v.email as visitor_email', 'v.phone as visitor_phone', 'v.current_url', 'v.country', 'w.name as website_name', 'u.name as assignee_name', 'ta.tg_name as tg_assignee')
    .orderBy('c.last_message_at', 'desc').limit(Math.min(Number(req.query.limit) || 50, 200));
  if (req.query.status) q.where('c.status', req.query.status);
  if (req.query.website_id) q.where('c.website_id', req.query.website_id);
  if (req.query.channel) q.where('c.channel', String(req.query.channel));
  if (req.query.exclude_channel) q.whereNot('c.channel', String(req.query.exclude_channel)); // Inbox = website chats only (emails have their own tab)
  // Inbox categories: website (live chat + offline form), whatsapp, email, social (Facebook Messenger + Instagram).
  const SOCIAL = ['messenger', 'instagram']; const NOT_WEBSITE = ['whatsapp', 'email', ...SOCIAL];
  const catFilter = (x, cat) => (cat === 'website' ? x.whereNotIn('c.channel', NOT_WEBSITE) : cat === 'social' ? x.whereIn('c.channel', SOCIAL)
    : ['whatsapp', 'email'].includes(cat) ? x.where('c.channel', cat) : x);
  catFilter(q, String(req.query.category || ''));
  if (req.query.mailbox_id) q.where('c.mailbox_id', String(req.query.mailbox_id)); // Email page: one connected mailbox
  if (req.query.assigned === 'me') q.where('c.assigned_user_id', req.user.id);
  if (req.query.assigned === 'unassigned') q.whereNull('c.assigned_user_id');
  if (req.query.q) q.where((x) => x.where('c.subject', 'like', `%${req.query.q}%`).orWhere('v.email', 'like', `%${req.query.q}%`).orWhere('v.name', 'like', `%${req.query.q}%`).orWhere('v.phone', 'like', `%${req.query.q}%`));
  if (req.query.related) q.limit(500);
  let rows = await q;
  // Emails related to the website's business: the subject or the customer's first message has one of its keywords.
  const mails = rows.filter((c) => c.channel === 'email');
  if (mails.length) {
    const kw = Object.fromEntries((await db('websites').whereIn('id', [...new Set(mails.map((c) => c.website_id))]).select('id', 'widget_config')).map((w) => [w.id, chat.emailKeywords(w)]));
    const first = {};
    for (const m of await db('messages').whereIn('conversation_id', mails.map((c) => c.id)).where({ sender_type: 'visitor' }).orderBy('created_at').select('conversation_id', 'body')) if (!(m.conversation_id in first)) first[m.conversation_id] = m.body;
    for (const c of mails) c.related = chat.matchedWords(`${c.subject || ''}\n${String(first[c.id] || '').slice(0, 5000)}`, kw[c.website_id], 4);
  }
  if (req.query.related) rows = rows.filter((c) => c.related?.length).slice(0, Math.min(Number(req.query.limit) || 50, 200));
  // Open-chat count per category, for the numbers on the category tabs.
  let counts;
  if (req.query.with_counts) {
    const byCh = await chat.conversationScope(db('conversations as c'), req.org.id, { ...req.member, user_id: req.user.id })
      .where('c.status', 'open').groupBy('c.channel').select('c.channel').count({ n: '*' });
    counts = { all: 0, website: 0, whatsapp: 0, email: 0, social: 0 };
    for (const { channel, n } of byCh) { const k = SOCIAL.includes(channel) ? 'social' : ['whatsapp', 'email'].includes(channel) ? channel : 'website'; counts[k] += Number(n); counts.all += Number(n); }
  }
  // Email page: the connected mailboxes, each with its open emails, for the mailbox tabs.
  let mailboxList;
  if (req.query.with_counts && req.query.category === 'email') {
    const open = Object.fromEntries((await chat.conversationScope(db('conversations as c'), req.org.id, { ...req.member, user_id: req.user.id })
      .where({ 'c.status': 'open', 'c.channel': 'email' }).whereNotNull('c.mailbox_id').groupBy('c.mailbox_id').select('c.mailbox_id').count({ n: '*' })).map((r) => [r.mailbox_id, Number(r.n)]));
    mailboxList = (await mailboxes.listMailboxes(req.org.id)).map((m) => ({ id: m.id, email: m.email, display_name: m.display_name || null, open: open[m.id] || 0 }));
  }
  res.json({ conversations: rows.map((c) => ({ ...c, tags: fromJson(c.tags, []), bot_active: !!c.bot_active })), counts, mailboxes: mailboxList });
});
r.get(`${base}/conversations/:id`, async (req, res) => {
  const c = await chat.getConversationFor(req.org.id, { ...req.member, user_id: req.user.id }, req.params.id);
  const messages = await db('messages').where({ conversation_id: c.id, org_id: req.org.id }).orderBy('created_at').limit(1000);
  const visitor = c.visitor_id ? await db('visitors').where({ id: c.visitor_id, org_id: req.org.id }).first() : null;
  const contact = c.contact_id ? await db('contacts').where({ id: c.contact_id, org_id: req.org.id }).first() : null;
  const website = await db('websites').where({ id: c.website_id }).select('id', 'name', 'url').first();
  if (visitor) delete visitor.token_hash;
  res.json({ conversation: { ...c, tags: fromJson(c.tags, []), bot_active: !!c.bot_active }, messages: messages.map(chat.publicMessage), visitor, contact, website,
    visitor_online: visitor ? presence.isVisitorOnline(c.website_id, visitor.id) : false });
});
// Photo or document from an agent (body = the file, x-file-name = its name); sent with the next message.
r.post(`${base}/files`, express.raw({ type: () => true, limit: files.MAX_BYTES + 1024 }), async (req, res) => {
  const file = await files.saveUpload(req.org.id, { type: 'agent', id: req.user.id }, { name: decodeURIComponent(req.get('x-file-name') || 'file'), buffer: Buffer.isBuffer(req.body) ? req.body : null });
  res.status(201).json({ file });
});
r.post(`${base}/conversations/:id/messages`, async (req, res) => {
  const b = validate(z.object({ body: z.string().max(10000).default(''), is_internal_note: z.boolean().optional(), attachments: z.array(z.union([z.string(), z.object({ id: z.string() }).passthrough()])).max(10).optional() }), req.body);
  b.attachments = await files.resolveAttachments(req.org.id, { type: 'agent' }, b.attachments);
  res.status(201).json({ message: await chat.agentMessage(req.org.id, { ...req.member, user_id: req.user.id }, req.user, req.params.id, b) });
});
// Google Meet: create a meeting and send its link to the customer in this chat.
r.post(`${base}/conversations/:id/meet`, async (req, res) => {
  const b = validate(z.object({ starts_at: z.string().datetime().optional(), timezone: z.string().max(64).optional() }), req.body);
  const at = b.starts_at ? new Date(b.starts_at) : null; let when = null;
  if (at) {
    if (at <= new Date()) throw badRequest('Choose a time in the future.');
    if (at - Date.now() > 365 * 86400000) throw badRequest('Choose a time within one year.');
    try { when = meet.meetingTime(at, b.timezone || 'Asia/Colombo'); } catch { throw badRequest('Unknown time zone'); }
  }
  const member = { ...req.member, user_id: req.user.id };
  const conv = await chat.getConversationFor(req.org.id, member, req.params.id);
  if ((await getEntitlements(req.org.id)).restricted) throw badRequest('Workspace is restricted. Update billing to continue replying.');
  const url = await meet.createMeeting(req.org.id);
  const message = await chat.agentMessage(req.org.id, member, req.user, req.params.id, { body: when ? `Our Google Meet is scheduled for ${when}.\nJoin here: ${url}` : `Join our Google Meet: ${url}` });
  if (!at) return res.status(201).json({ url, message });
  // Remind the agent 10 minutes before (🔔, desktop notification, email); it opens this chat with the Join button.
  const v = conv.visitor_id ? await db('visitors').where({ id: conv.visitor_id, org_id: req.org.id }).first() : null;
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: b.timezone || 'Asia/Colombo', hour: 'numeric', minute: '2-digit', hour12: true }).format(at);
  const task = await crm.createTask(req.org.id, req.user, { title: `Google Meet with ${v?.name || v?.phone || v?.email || 'customer'} at ${time}`, due_at: new Date(Math.max(Date.now(), at - 10 * 60000)), conversation_id: conv.id });
  res.status(201).json({ url, message, when, task });
});
r.get(`${base}/google-meet`, async (req, res) => res.json(await meet.status(req.org.id, { admin: ['owner', 'admin'].includes(req.member.role) })));
r.put(`${base}/google-meet`, requireRole('admin'), async (req, res) => {
  await meet.saveKeys(req.org.id, validate(z.object({ client_id: z.string().max(300), client_secret: z.string().max(300).nullish() }), req.body), req.user);
  res.json(await meet.status(req.org.id, { admin: true }));
});
r.post(`${base}/google-meet/connect`, requireRole('admin'), async (req, res) => res.json({ url: await meet.connectUrl(req.org.id, req.user) }));
r.delete(`${base}/google-meet`, requireRole('admin'), async (req, res) => { await meet.disconnect(req.org.id, req.user); res.json({ ok: true }); });
// Applantics ERP: make a quotation or invoice for this chat; the ERP sends the PDF back into it.
r.post(`${base}/conversations/:id/erp-link`, async (req, res) => {
  const b = validate(z.object({ kind: z.enum(Object.keys(erp.KINDS)) }), req.body);
  res.json({ url: await erp.startLink(req.org.id, { ...req.member, user_id: req.user.id }, req.user, req.params.id, b.kind) });
});
r.post(`${base}/conversations/:id/erp-request`, async (req, res) => {
  const b = validate(z.object({ kind: z.enum(Object.keys(erp.KINDS)), note: z.string().trim().max(2000).optional() }), req.body);
  await erp.sendRequest(req.org.id, { ...req.member, user_id: req.user.id }, req.user, req.params.id, b);
  res.status(201).json({ ok: true });
});
r.get(`${base}/erp`, async (req, res) => res.json(await erp.status(req.org.id, { admin: ['owner', 'admin'].includes(req.member.role) })));
r.post(`${base}/erp/code`, requireRole('admin'), async (req, res) => res.status(201).json({ code: await erp.createCode(req.org.id, req.user) }));
r.delete(`${base}/erp`, requireRole('admin'), async (req, res) => { await erp.disconnect(req.org.id, req.user); res.json({ ok: true }); });
// Sales stage from the chat screen: Interested / Quotation sent / Won / Lost (creates the CRM contact if the chat has none).
r.post(`${base}/conversations/:id/stage`, async (req, res) => {
  const b = validate(z.object({ stage: z.enum(crm.STAGES), deal_value: z.number().min(0).max(1e12).nullable().optional() }), req.body);
  const conv = await chat.getConversationFor(req.org.id, { ...req.member, user_id: req.user.id }, req.params.id);
  res.json(await salesauto.markFromChat(conv, req.user, b));
});
r.patch(`${base}/conversations/:id`, async (req, res) => {
  const b = validate(z.object({ status: z.enum(['open', 'pending', 'closed']).optional(), assigned_user_id: z.string().nullable().optional(), department_id: z.string().nullable().optional(), tags: z.array(z.string().max(50)).optional() }), req.body);
  if (b.department_id) await owned(req.org.id, 'departments', b.department_id, 'department');
  res.json({ conversation: await chat.updateConversation(req.org.id, { ...req.member, user_id: req.user.id }, req.user, req.params.id, b) });
});
r.post(`${base}/conversations/:id/takeover`, async (req, res) => {
  res.json({ conversation: await chat.takeover(req.org.id, { ...req.member, user_id: req.user.id }, req.user, req.params.id) });
});

// ------------------------------------------------------------------ visitors

r.get(`${base}/visitors`, async (req, res) => {
  const live = presence.orgVisitors(req.org.id);
  const ids = live.map((v) => v.visitorId);
  const rows = ids.length ? await db('visitors').where({ org_id: req.org.id }).whereIn('id', ids) : [];
  const ent = await getEntitlements(req.org.id);
  // Known customers: their CRM contact, and their past chats (by visitor or contact), so agents can recognise and reach them.
  const contactIds = [...new Set(rows.map((v) => v.contact_id).filter(Boolean))];
  const contacts = Object.fromEntries((contactIds.length ? await db('contacts').where({ org_id: req.org.id }).whereIn('id', contactIds) : []).map((c) => [c.id, c]));
  const convs = ids.length ? await db('conversations').where({ org_id: req.org.id }).where((q) => { q.whereIn('visitor_id', ids); if (contactIds.length) q.orWhereIn('contact_id', contactIds); })
    .select('id', 'visitor_id', 'contact_id', 'status', 'last_message_at').orderBy('last_message_at', 'desc') : [];
  // Online since: the start of the current visit (so a server restart does not reset it), else when the browser connected.
  const starts = Object.fromEntries((ids.length ? await db('visits').whereIn('visitor_id', ids).groupBy('visitor_id').select('visitor_id').max({ at: 'created_at' }) : []).map((x) => [x.visitor_id, Date.parse(x.at)]));
  const since = (id) => { const s = live.find((l) => l.visitorId === id)?.since; const v = starts[id]; return v && s && v <= s && s - v < 12 * 3600000 ? v : s; };
  res.json({ limit: ent.limits.max_concurrent_visitors ?? null,
    visitors: rows.map((v) => {
      const c = contacts[v.contact_id] || null;
      const mine = convs.filter((x) => x.visitor_id === v.id || (v.contact_id && x.contact_id === v.contact_id));
      const phone = v.phone || c?.phone || null;
      return { id: v.id, website_id: v.website_id, name: v.name || c?.name || null, email: v.email || c?.email || null, phone, contact_id: v.contact_id || null,
        known: !!(v.name || v.email || v.phone || c), whatsapp_url: phone ? chat.whatsappLink(phone) : null,
        chats: mine.length, last_conversation_id: mine[0]?.id || null, last_chat_at: mine[0]?.last_message_at || null, open_conversation_id: mine.find((x) => x.status !== 'closed')?.id || null,
        country: v.country && v.country !== '--' ? v.country : null, region: v.region || null, city: v.city || null, current_url: v.current_url, current_title: v.current_title, referrer: v.referrer, page_views: v.page_views, visits: v.visits, online_since: since(v.id), user_agent: v.user_agent,
        source: v.source || 'direct', source_detail: v.source_detail || null, utm_campaign: v.utm_campaign || null, utm_term: v.utm_term || null, landing_url: v.landing_url || null };
    }).sort((a, b) => (b.known - a.known) || ((b.online_since || 0) - (a.online_since || 0))) });
});
// Past visits in a period (today, this week, this month: the browser sends its own local start time), each with exactly where it came from.
r.get(`${base}/visitors/history`, async (req, res) => {
  const iso = (s, d) => { const t = Date.parse(String(s || '')); return Number.isFinite(t) ? new Date(t).toISOString() : d; };
  const to = iso(req.query.to, now());
  const from = iso(req.query.from, new Date(Date.parse(to) - 86400000).toISOString());
  const site = req.query.website_id ? String(req.query.website_id) : null;
  const scope = (q) => { q.where('x.org_id', req.org.id).where('x.created_at', '>=', from).where('x.created_at', '<', to).whereNot('x.source', 'bot'); if (site) q.where('x.website_id', site); return q; };
  const LIMIT = 1000;
  const [rows, bySource, [{ n: total }], [{ n: people }]] = await Promise.all([
    scope(db('visits as x')).leftJoin('visitors as v', 'v.id', 'x.visitor_id').orderBy('x.created_at', 'desc').limit(LIMIT)
      .select('x.id', 'x.visitor_id', 'x.website_id', 'x.source', 'x.source_detail', 'x.utm_campaign', 'x.utm_term', 'x.landing_url', 'x.referrer', 'x.created_at',
        'v.name', 'v.email', 'v.phone', 'v.contact_id', 'v.country', 'v.region', 'v.city', 'v.user_agent', 'v.visits', 'v.page_views', 'v.last_seen_at', 'v.banned'),
    scope(db('visits as x')).select('x.source').count({ n: '*' }).groupBy('x.source'),
    scope(db('visits as x')).count({ n: '*' }),
    scope(db('visits as x')).countDistinct({ n: 'x.visitor_id' }),
  ]);
  const ai = await scope(db('visits as x')).where('x.source', 'ai').select('x.source_detail').count({ n: '*' }).groupBy('x.source_detail').orderBy('n', 'desc');
  // Which other websites sent visitors (the referring domain, or the utm_source of a tagged link): the top 30.
  const refs = await scope(db('visits as x')).where('x.source', 'referral').select('x.source_detail').count({ n: '*' }).groupBy('x.source_detail').orderBy('n', 'desc').limit(30);
  const vids = [...new Set(rows.map((r) => r.visitor_id).filter(Boolean))];
  const contactIds = [...new Set(rows.map((r) => r.contact_id).filter(Boolean))];
  const contacts = Object.fromEntries((contactIds.length ? await db('contacts').where({ org_id: req.org.id }).whereIn('id', contactIds).select('id', 'name', 'email', 'phone') : []).map((c) => [c.id, c]));
  const convs = vids.length ? await db('conversations').where({ org_id: req.org.id }).whereIn('visitor_id', vids).where('created_at', '>=', from).select('id', 'visitor_id', 'created_at', 'status').orderBy('created_at') : [];
  // A chat belongs to the visit it started in: the visitor's latest visit at or before the chat.
  const chatOf = {}; const byVisitor = {};
  for (const r of rows) (byVisitor[r.visitor_id] ||= []).push(r);
  for (const cv of convs) { const v = (byVisitor[cv.visitor_id] || []).find((x) => x.created_at <= cv.created_at); if (v && !chatOf[v.id]) chatOf[v.id] = cv; }
  res.json({ from, to, total: Number(total), visitors: Number(people), limit: LIMIT,
    sources: Object.fromEntries(bySource.map((s) => [s.source || 'direct', Number(s.n)])),
    ai: Object.fromEntries(ai.map((x) => [x.source_detail || 'Other AI', Number(x.n)])), // which AI assistant: { ChatGPT: 62, Gemini: 4 }
    referral: Object.fromEntries(refs.map((x) => [x.source_detail || 'Unknown website', Number(x.n)])), // which website: { 'blog.example.com': 12 }
    visits: rows.map((r) => {
      const c = contacts[r.contact_id] || null; const phone = r.phone || c?.phone || null; const conv = chatOf[r.id];
      return { id: r.id, visitor_id: r.visitor_id, website_id: r.website_id, at: r.created_at, source: r.source || 'direct', source_detail: r.source_detail, utm_campaign: r.utm_campaign, utm_term: r.utm_term || null,
        landing_url: r.landing_url, referrer: r.referrer, name: r.name || c?.name || null, email: r.email || c?.email || null, phone, contact_id: r.contact_id || null,
        known: !!(r.name || r.email || r.phone || c), whatsapp_url: phone ? chat.whatsappLink(phone) : null,
        country: r.country && r.country !== '--' ? r.country : null, region: r.region || null, city: r.city || null, user_agent: r.user_agent, visits: r.visits,
        online: r.visitor_id ? presence.isVisitorOnline(r.website_id, r.visitor_id) : false, conversation_id: conv?.id || null };
    }) });
});
r.post(`${base}/visitors/:id/ban`, requireRole('manager'), async (req, res) => {
  if (!await db('visitors').where({ id: req.params.id, org_id: req.org.id }).update({ banned: req.body?.banned !== false })) throw notFound();
  res.json({ ok: true });
});
r.post(`${base}/visitors/:id/invite`, async (req, res) => { // proactive chat invitation to a live visitor
  const v = await db('visitors').where({ id: req.params.id, org_id: req.org.id }).first();
  if (!v) throw notFound();
  const { bus } = await import('../../lib/bus.js');
  bus.emit('visitor.invite', { orgId: req.org.id, websiteId: v.website_id, visitorId: v.id, message: String(req.body?.message || 'Hi! Can we help you with anything?').slice(0, 500), agent: req.user.name });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ CRM contacts

const contactSchema = z.object({ name: z.string().max(200).optional().nullable(), email: z.string().email().optional().nullable(), phone: z.string().max(50).optional().nullable(),
  tags: z.array(z.string().max(50)).max(30).optional(), notes: z.string().max(10000).optional().nullable(), attributes: z.record(z.any()).optional(), website_id: z.string().optional().nullable(),
  stage: z.enum(crm.STAGES).optional(), deal_value: z.number().min(0).max(1e12).nullable().optional(), owner_user_id: z.string().nullable().optional() });
const serializeContact = (c) => ({ ...c, wa_opt_out: !!c.wa_opt_out, tags: fromJson(c.tags, []), attributes: fromJson(c.attributes, {}), stage: c.stage || 'new', deal_value: c.deal_value === null || c.deal_value === undefined ? null : Number(c.deal_value) });
r.get(`${base}/contacts`, async (req, res) => {
  const q = db('contacts').where({ org_id: req.org.id }).orderBy('created_at', 'desc').limit(Math.min(Number(req.query.limit) || 100, 500));
  if (req.query.q) q.andWhere((x) => x.where('email', 'like', `%${req.query.q}%`).orWhere('name', 'like', `%${req.query.q}%`).orWhere('phone', 'like', `%${req.query.q}%`));
  if (req.query.tag) q.andWhere('tags', 'like', `%${JSON.stringify(String(req.query.tag)).slice(1, -1)}%`);
  // One website: its contacts, and customers who chatted on it (a contact can talk to more than one website).
  if (req.query.website_id) {
    const site = String(req.query.website_id);
    q.andWhere((x) => x.where('contacts.website_id', site).orWhereExists(db('conversations as c').whereRaw('c.contact_id = contacts.id').where({ 'c.org_id': req.org.id, 'c.website_id': site })));
  }
  res.json({ contacts: (await q).map(serializeContact) });
});
r.get(`${base}/contacts/:id`, async (req, res) => {
  const c = await owned(req.org.id, 'contacts', req.params.id, 'contact');
  const conversations = await db('conversations').where({ org_id: req.org.id, contact_id: c.id }).orderBy('created_at', 'desc').limit(50);
  res.json({ contact: serializeContact(c), conversations, tasks: await crm.listTasks(req.org.id, { contactId: c.id, scope: 'all', status: 'all' }) });
});
r.post(`${base}/contacts`, async (req, res) => {
  const b = validate(contactSchema, req.body);
  if (b.website_id) await owned(req.org.id, 'websites', b.website_id, 'website');
  const row = { id: uuid(), org_id: req.org.id, ...b, email: b.email?.toLowerCase() || null, tags: toJson(b.tags || []), attributes: toJson(b.attributes || {}), created_at: now(), stage: b.stage || 'new', ...(b.stage === 'won' ? { won_at: now() } : {}) };
  await db('contacts').insert(row);
  if (row.stage === 'won') adconv.kick();
  res.status(201).json({ contact: serializeContact(row) });
});
r.patch(`${base}/contacts/:id`, async (req, res) => {
  const contact = await owned(req.org.id, 'contacts', req.params.id, 'contact');
  const b = validate(contactSchema.partial(), req.body);
  if (b.owner_user_id && !(await db('memberships').where({ org_id: req.org.id, user_id: b.owner_user_id, status: 'active' }).first())) throw badRequest('That person is not in this workspace');
  const { stage, deal_value, owner_user_id, ...rest } = b;
  const upd = { ...rest, ...crm.stagePatch(contact, { stage, deal_value, owner_user_id }), updated_at: now() };
  if (b.tags) upd.tags = toJson(b.tags);
  if (b.attributes) upd.attributes = toJson(b.attributes);
  await db('contacts').where({ id: req.params.id, org_id: req.org.id }).update(upd);
  if (upd.stage === 'won') adconv.kick(); // report the sale to Meta
  res.json({ ok: true });
});

// ------------------------------------------------------------------ sales pipeline + follow-up reminders
r.get(`${base}/sales-automation`, async (req, res) => res.json({ rules: await salesauto.getRules(req.org.id) }));
r.put(`${base}/sales-automation`, requireRole('admin'), async (req, res) => {
  const b = validate(z.object({ interest_words: z.boolean().optional(), quote_files: z.boolean().optional(), slip_alert: z.boolean().optional(), hot_alerts: z.boolean().optional(), lost_days: z.number().int().min(0).max(365).optional(),
    wa_phone: z.string().max(25).optional(), wa_integration_id: z.string().max(36).optional() }), req.body);
  if (b.wa_phone) { const d = b.wa_phone.replace(/\D/g, ''); if (d.length < 9 || d.length > 15) throw badRequest('Write your WhatsApp number with the country code, e.g. +94 77 123 4567'); b.wa_phone = `+${d.startsWith('0') ? `94${d.slice(1)}` : d}`; }
  if (b.wa_integration_id && !(await whatsapp.numberForOrg(req.org.id, b.wa_integration_id))) throw badRequest('Choose one of your connected WhatsApp numbers.');
  const rules = await salesauto.saveRules(req.org.id, b);
  await audit({ orgId: req.org.id, actorId: req.user.id, action: 'sales_automation.updated', targetType: 'organization', targetId: req.org.id, meta: b });
  res.json({ rules });
});
r.post(`${base}/sales-automation/sort-old`, requireRole('manager'), async (req, res) => {
  const moved = await salesauto.sortOldLeads(req.org.id);
  await audit({ orgId: req.org.id, actorId: req.user.id, action: 'sales_automation.sorted_old_leads', targetType: 'organization', targetId: req.org.id, meta: moved });
  res.json(moved);
});
r.post(`${base}/contacts/bulk-stage`, requireRole('manager'), async (req, res) => {
  const b = validate(z.object({ ids: z.array(z.string().max(36)).min(1).max(5000), stage: z.enum(crm.STAGES) }), req.body);
  const moved = await salesauto.bulkStage(req.org.id, b.ids, b.stage);
  await audit({ orgId: req.org.id, actorId: req.user.id, action: 'contacts.bulk_stage', targetType: 'organization', targetId: req.org.id, meta: { stage: b.stage, moved } });
  res.json({ moved });
});
r.post(`${base}/sales-automation/wa-test`, requireRole('admin'), async (req, res) => {
  const r2 = await salesauto.sendWaAlert(req.org.id, `✅ Test from Applantics LiveChat: sales lead alerts will arrive on this WhatsApp.`);
  if (!r2.ok) throw badRequest(r2.error);
  res.json({ ok: true });
});
r.post(`${base}/sales-automation/wa-template`, requireRole('admin'), requireFeature('whatsapp'), async (req, res) => res.status(201).json(await salesauto.createAlertTemplate(req.org.id, req.user)));
// Customer list for a Facebook / Instagram Custom Audience (Ads Manager → Audiences → Custom audience → Customer list), in Meta's column format.
// Default: leads who did not buy yet (new, interested, quotation sent, lost), to show them follow-up ads. Won customers can be exported separately to exclude them.
r.get(`${base}/facebook-audience.csv`, requireRole('manager'), async (req, res) => {
  const stages = String(req.query.stages || 'new,interested,quotation,lost').split(',').filter((s) => crm.STAGES.includes(s));
  if (!stages.length) throw badRequest('Choose at least one stage');
  const days = Number(req.query.days) > 0 ? Math.min(Number(req.query.days), 3650) : 0;
  const q = db('contacts').where({ org_id: req.org.id }).whereIn('stage', stages).where((x) => x.whereNotNull('phone').orWhereNotNull('email')).select('name', 'email', 'phone');
  if (days) q.where('created_at', '>=', new Date(Date.now() - days * 86400000).toISOString());
  // One website: people who first came from it, or who chatted / visited there.
  let site = null;
  if (req.query.website_id) {
    site = await db('websites').where({ id: String(req.query.website_id), org_id: req.org.id }).first('id', 'name', 'url');
    if (!site) throw notFound('Website not found');
    q.where((x) => x.where('website_id', site.id)
      .orWhereIn('id', db('conversations').where({ org_id: req.org.id, website_id: site.id }).whereNotNull('contact_id').select('contact_id'))
      .orWhereIn('id', db('visitors').where({ org_id: req.org.id, website_id: site.id }).whereNotNull('contact_id').select('contact_id')));
  }
  const cc = config.whatsapp.countryCode;
  // Phone with country code, digits only (0771234567 → 94771234567), as Meta asks.
  const phone = (p) => { let d = String(p || '').replace(/\D/g, ''); if (d.startsWith('00')) d = d.slice(2); else if (d.startsWith('0')) d = cc + d.slice(1); return d.length >= 8 && d.length <= 15 ? d : ''; };
  const cell = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const seen = new Set(); const lines = ['email,phone,fn,ln,country'];
  for (const c of await q) {
    const ph = phone(c.phone); const em = c.email ? String(c.email).trim().toLowerCase() : '';
    if (!ph && !em) continue;
    const key = `${em}|${ph}`; if (seen.has(key)) continue; seen.add(key);
    const [fn, ...rest] = String(c.name || '').trim().split(/\s+/);
    const country = ph.startsWith(cc) ? ({ 94: 'LK' }[cc] || '') : '';
    lines.push([em, ph, (fn || '').toLowerCase(), rest.join(' ').toLowerCase(), country].map(cell).join(','));
  }
  if (req.query.count) return res.json({ size: lines.length - 1 });
  const slug = site ? `${String(site.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'website'}-` : '';
  const name = `facebook-audience-${slug}${stages.join('-')}-${new Date().toISOString().slice(0, 10)}.csv`;
  res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="${name}"`).set('X-Audience-Size', String(lines.length - 1)).send(`${lines.join('\n')}\n`);
});

/** Board: contacts per stage (newest activity first, up to 150 each) with their next follow-up, and leads / sales per traffic source. */
r.get(`${base}/pipeline`, async (req, res) => {
  const days = [30, 90, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 0;
  const search = String(req.query.q || '').trim();
  const stages = {};
  for (const st of crm.STAGES) {
    const q = db('contacts').where({ org_id: req.org.id, stage: st }).orderByRaw('coalesce(stage_changed_at, created_at) desc').limit(150);
    if (search) q.andWhere((x) => x.where('name', 'like', `%${search}%`).orWhere('phone', 'like', `%${search}%`).orWhere('email', 'like', `%${search}%`));
    const [rows, total, value] = await Promise.all([q, db('contacts').where({ org_id: req.org.id, stage: st }).count({ n: '*' }).first(), db('contacts').where({ org_id: req.org.id, stage: st }).sum({ v: 'deal_value' }).first()]);
    stages[st] = { total: Number(total.n), value: Number(value.v) || 0, contacts: rows.map((c) => ({ id: c.id, name: c.name, phone: c.phone, email: c.email, source: c.source, source_detail: c.source_detail, utm_campaign: c.utm_campaign, utm_term: c.utm_term || null, deal_value: c.deal_value === null ? null : Number(c.deal_value), stage_changed_at: c.stage_changed_at, created_at: c.created_at })) };
  }
  const ids = Object.values(stages).flatMap((s) => s.contacts.map((c) => c.id));
  const next = ids.length ? await db('tasks').where({ org_id: req.org.id }).whereIn('contact_id', ids).whereNull('done_at').orderBy('due_at', 'asc').select('contact_id', 'title', 'due_at') : [];
  const nextBy = {}; for (const t of next) nextBy[t.contact_id] ||= t;
  for (const s of Object.values(stages)) for (const c of s.contacts) c.next_task = nextBy[c.id] || null;
  const scores = await crm.leadScores(req.org.id, Object.entries(stages).flatMap(([st, s]) => s.contacts.map((c) => ({ ...c, stage: st }))));
  for (const s of Object.values(stages)) for (const c of s.contacts) c.lead_score = scores[c.id] || null;
  res.json({ stages, report: await crm.sourceReport(req.org.id, days), keywords: await crm.keywordReport(req.org.id, days), days });
});
const taskSchema = z.object({ title: z.string().min(1).max(300), due_at: z.string().refine((d) => !Number.isNaN(Date.parse(d)), 'Choose a date and time'), contact_id: z.string().nullable().optional(),
  conversation_id: z.string().nullable().optional(), assigned_user_id: z.string().nullable().optional() });
r.get(`${base}/tasks`, async (req, res) => {
  const endOfToday = !Number.isNaN(Date.parse(req.query.end_of_today)) ? new Date(req.query.end_of_today).toISOString() : new Date(new Date().setHours(23, 59, 59, 999)).toISOString();
  res.json({ tasks: await crm.listTasks(req.org.id, { userId: req.user.id, scope: req.query.scope === 'all' ? 'all' : 'mine', status: ['done', 'all'].includes(req.query.status) ? req.query.status : 'open',
    contactId: req.query.contact_id, conversationId: req.query.conversation_id }), due: await crm.dueCount(req.org.id, req.user.id, endOfToday) });
});
// "Need call": what customers typed back to the WhatsApp call offer (done / not done with PATCH /tasks/:id).
r.get(`${base}/calls`, async (req, res) => {
  const days = Math.min(90, Math.max(1, Number(req.query.days) || 14));
  res.json({ calls: await followup.listCallRequests(req.org.id, { days }), open: await followup.openCallRequests(req.org.id), days });
});
r.post(`${base}/tasks`, async (req, res) => res.status(201).json({ task: await crm.createTask(req.org.id, req.user, validate(taskSchema, req.body)) }));
r.patch(`${base}/tasks/:id`, async (req, res) => {
  const b = validate(taskSchema.partial().extend({ done: z.boolean().optional() }), req.body);
  res.json({ task: await crm.updateTask(req.org.id, req.params.id, b) });
});
r.delete(`${base}/tasks/:id`, async (req, res) => { await crm.deleteTask(req.org.id, req.params.id); res.json({ ok: true }); });

r.delete(`${base}/contacts/:id`, requireRole('manager'), async (req, res) => {
  if (!await db('contacts').where({ id: req.params.id, org_id: req.org.id }).delete()) throw notFound();
  res.json({ ok: true });
});

// ------------------------------------------------------------------ generic tenant collections

function collection(path, table, { schema, feature, limitKey, minRole = 'manager', serialize = (x) => x, json = [], refs = {}, prepare, listFilter = (q) => q }) {
  const ser = (row) => { const o = { ...row }; for (const k of json) o[k] = fromJson(o[k], null); return serialize(o); };
  const enc = (b) => { const o = { ...b }; for (const k of json) if (o[k] !== undefined) o[k] = toJson(o[k]); return o; };
  const guard = feature ? [requireFeature(feature)] : [];
  r.get(`${base}/${path}`, async (req, res) => res.json({ items: (await listFilter(db(table).where({ org_id: req.org.id })).orderBy('created_at', 'desc')).map(ser) }));
  r.post(`${base}/${path}`, requireRole(minRole), ...guard, async (req, res) => {
    let b = validate(schema, req.body);
    for (const [k, t] of Object.entries(refs)) if (b[k]) await owned(req.org.id, t, b[k]);
    if (limitKey) await assertCanAdd(req.org.id, limitKey, await count(table, req.org.id));
    if (prepare) b = await prepare(req, b);
    const row = { id: uuid(), org_id: req.org.id, ...enc(b), created_at: now() };
    await db(table).insert(row);
    res.status(201).json({ item: ser(row) });
  });
  r.patch(`${base}/${path}/:id`, requireRole(minRole), ...guard, async (req, res) => {
    let b = validate(schema.partial(), req.body);
    for (const [k, t] of Object.entries(refs)) if (b[k]) await owned(req.org.id, t, b[k]);
    if (prepare) b = await prepare(req, b, true);
    if (!await db(table).where({ id: req.params.id, org_id: req.org.id }).update({ ...enc(b), updated_at: now() })) throw notFound();
    res.json({ item: ser(await db(table).where({ id: req.params.id }).first()) });
  });
  r.delete(`${base}/${path}/:id`, requireRole(minRole), async (req, res) => {
    if (!await db(table).where({ id: req.params.id, org_id: req.org.id }).delete()) throw notFound();
    if (limitKey) await clearCountAlerts(req.org.id, limitKey);
    res.json({ ok: true });
  });
}

collection('campaigns', 'campaigns', {
  feature: 'campaigns', limitKey: 'max_campaigns', json: ['trigger'], refs: { website_id: 'websites' },
  schema: z.object({ name: z.string().min(1).max(200), website_id: z.string().nullable().optional(), message: z.string().min(1).max(1000), is_active: z.boolean().optional(),
    trigger: z.object({ type: z.enum(['time_on_page', 'url_match', 'returning_visitor', 'page_views', 'exit_intent']), value: z.union([z.string(), z.number()]).optional() }) }),
});
collection('automations', 'automations', {
  feature: 'automation', limitKey: 'max_automations', json: ['conditions', 'actions'], refs: { website_id: 'websites' },
  schema: z.object({ name: z.string().min(1).max(200), website_id: z.string().nullable().optional(), event: z.enum(['conversation.created', 'message.received']), is_active: z.boolean().optional(),
    is_advanced: z.boolean().optional(),
    conditions: z.array(z.object({ field: z.string().max(60), op: z.enum(['contains', 'not_contains', 'equals', 'starts_with']), value: z.string().max(500) })).max(20),
    actions: z.array(z.object({ type: z.enum(['assign_department', 'assign_user', 'send_message', 'add_tag', 'close', 'webhook', 'enable_bot']), value: z.string().max(1000).optional() })).min(1).max(10) }),
  prepare: async (req, b) => {
    if (b.is_advanced || (b.conditions?.length > 2) || (b.actions?.length > 2)) {
      const ent = await getEntitlements(req.org.id);
      if (!ent.features.has('advanced_automation')) throw new AppError(402, 'feature_unavailable', 'Rules with more than 2 conditions or actions require Advanced automation.', { feature: 'advanced_automation', upgrade_url: '/app#/billing' });
      b.is_advanced = true;
    }
    for (const a of b.actions || []) {
      if (a.type === 'assign_department') await owned(req.org.id, 'departments', a.value, 'department');
      if (a.type === 'assign_user' && !await db('memberships').where({ org_id: req.org.id, user_id: a.value }).first()) throw badRequest('Unknown team member');
    }
    return b;
  },
});
collection('canned-responses', 'canned_responses', {
  minRole: 'agent', schema: z.object({ shortcut: z.string().min(1).max(50), body: z.string().min(1).max(5000) }),
  prepare: async (req, b, isUpdate) => {
    const ent = await getEntitlements(req.org.id);
    const existing = await count('canned_responses', req.org.id);
    if (!isUpdate && !ent.features.has('canned_responses') && existing >= 5) throw new AppError(402, 'feature_unavailable', 'Shared canned responses beyond 5 require the Professional plan.', { feature: 'canned_responses', upgrade_url: '/app#/billing' });
    return { ...b, created_by: req.user.id };
  },
});
collection('knowledge', 'knowledge_articles', {
  feature: 'ai_chatbot', refs: { website_id: 'websites' },
  schema: z.object({ title: z.string().min(1).max(300), body: z.string().min(1).max(20000), website_id: z.string().nullable().optional() }),
});
// Telegram (two-way): dedicated routes because connecting talks to the Telegram API.
r.get(`${base}/telegram`, requireRole('admin'), async (req, res) => {
  const rows = await db('integrations').where({ org_id: req.org.id, type: 'telegram' }).orderBy('created_at');
  res.json({ mode: telegram.usePolling() ? 'polling' : 'webhook', items: rows.map((i) => { const c = fromJson(i.config, {});
    return { id: i.id, website_id: i.website_id, is_active: !!i.is_active, bot_username: c.bot_username, chat_title: c.chat_title, connected: !!c.chat_id, privacy_warning: !!c.privacy_on, connect_command: `/connect@${c.bot_username} ${c.connect_code}`, daily_report: c.daily_report !== false, created_at: i.created_at }; }) });
});
r.post(`${base}/telegram`, requireRole('admin'), async (req, res) => {
  const b = validate(z.object({ bot_token: z.string().min(10).max(200), website_id: z.string().nullable().optional() }), req.body);
  if (b.website_id) await owned(req.org.id, 'websites', b.website_id, 'website');
  const row = await telegram.connectTelegram(req.org.id, b, req.user);
  const c = fromJson(row.config, {});
  res.status(201).json({ id: row.id, bot_username: c.bot_username, connect_command: `/connect@${c.bot_username} ${c.connect_code}` });
});
r.patch(`${base}/telegram/:id`, requireRole('admin'), async (req, res) => {
  const { daily_report: report, ...b } = validate(z.object({ is_active: z.boolean().optional(), website_id: z.string().nullable().optional(), daily_report: z.boolean().optional() }), req.body);
  if (b.website_id) await owned(req.org.id, 'websites', b.website_id, 'website');
  const row = await db('integrations').where({ id: req.params.id, org_id: req.org.id, type: 'telegram' }).first();
  if (!row) throw notFound();
  await db('integrations').where({ id: row.id }).update({ ...b, ...(report === undefined ? {} : { config: toJson({ ...fromJson(row.config, {}), daily_report: report }) }), updated_at: now() });
  res.json({ ok: true });
});
r.post(`${base}/telegram/:id/test`, requireRole('admin'), async (req, res) => { await telegram.sendTest(req.org.id, req.params.id); res.json({ ok: true }); });
r.delete(`${base}/telegram/:id`, requireRole('admin'), async (req, res) => { await telegram.disconnectTelegram(req.org.id, req.params.id, req.user); res.json({ ok: true }); });

// Workspace email (SMTP, e.g. a cPanel mailbox). The password is write-only.
const smtpSchema = z.object({
  host: z.string().min(3).max(253).regex(/^[a-zA-Z0-9.-]+$/, 'Enter a host name like mail.yourdomain.com'),
  port: z.coerce.number().int().min(1).max(65535), security: z.enum(['ssl', 'starttls', 'none']),
  username: z.string().max(255).optional(), password: z.string().max(500).optional(),
  from_name: z.string().max(100).optional(), from_email: z.string().email(), reply_to: z.string().email().optional().or(z.literal('')),
  allow_invalid_cert: z.boolean().optional(), email_visitors: z.boolean().optional(), send_transcripts: z.boolean().optional(), notify_team: z.boolean().optional(),
});
r.get(`${base}/email-settings`, requireRole('admin'), async (req, res) => res.json(await emailSvc.getEmailSettings(req.org.id)));
r.put(`${base}/email-settings`, requireRole('admin'), async (req, res) => res.json(await emailSvc.saveEmailSettings(req.org.id, validate(smtpSchema, req.body), req.user)));
r.patch(`${base}/email-settings`, requireRole('admin'), async (req, res) => res.json(await emailSvc.setEmailActive(req.org.id, validate(z.object({ is_active: z.boolean() }), req.body).is_active)));
r.post(`${base}/email-settings/test`, requireRole('admin'), async (req, res) => {
  if (!(await hit(`smtptest:${req.org.id}`, 10)).ok) throw new AppError(429, 'rate_limited', 'Too many test emails. Try again in a few minutes.');
  await emailSvc.sendTestEmail(req.org.id, validate(z.object({ to: z.string().email() }), req.body).to);
  res.json({ ok: true });
});
r.delete(`${base}/email-settings`, requireRole('admin'), async (req, res) => { await emailSvc.deleteEmailSettings(req.org.id, req.user); res.json({ ok: true }); });

// Amazon SES for email campaigns (SMTP credentials from SES; the password is write-only). Bounces come back on the SNS URL shown.
const sesSchema = z.object({ region: z.string().min(6).max(30), username: z.string().min(1).max(255), password: z.string().max(500).optional(),
  config_set: z.string().max(64).regex(/^[A-Za-z0-9_-]*$/, 'Use the configuration set name as shown in SES').optional(), use_for_campaigns: z.boolean().optional(),
  domains: z.union([z.string().max(2000), z.array(z.string().max(253)).max(50)]).optional() });
r.get(`${base}/email-ses`, requireRole('admin'), async (req, res) => res.json(await sesSvc.getSesSettings(req.org.id)));
r.put(`${base}/email-ses`, requireRole('admin'), async (req, res) => res.json(await sesSvc.saveSesSettings(req.org.id, validate(sesSchema, req.body), req.user)));
r.patch(`${base}/email-ses`, requireRole('admin'), async (req, res) => res.json(await sesSvc.setSesActive(req.org.id, validate(z.object({ is_active: z.boolean() }), req.body).is_active)));
r.delete(`${base}/email-ses`, requireRole('admin'), async (req, res) => { await sesSvc.deleteSesSettings(req.org.id, req.user); res.json({ ok: true }); });
/** For the campaign form: are campaigns sent through Amazon SES, and for which sender domains? */
r.get(`${base}/email-sending`, requireRole('manager'), async (req, res) => { const s = await sesSvc.sesForCampaigns(req.org.id); res.json({ ses: !!s, region: s?.region || null, domains: s?.domains || [] }); });

// Email inboxes (IMAP in, SMTP out). Any agent can answer; admins manage the mailboxes. Passwords are write-only.
const mailboxSchema = z.object({
  email: z.string().email().max(255), display_name: z.string().max(100).optional(), username: z.string().max(255).optional(), password: z.string().max(500).optional(),
  imap_host: z.string().max(253).regex(/^[a-zA-Z0-9.-]*$/, 'Enter a host name like mail.yourdomain.com').optional(), imap_port: z.coerce.number().int().min(1).max(65535).optional(),
  smtp_host: z.string().max(253).regex(/^[a-zA-Z0-9.-]*$/, 'Enter a host name like mail.yourdomain.com').optional(), smtp_port: z.coerce.number().int().min(1).max(65535).optional(),
  website_id: z.string().max(36).optional().or(z.literal('')), allow_invalid_cert: z.boolean().optional(), import_days: z.coerce.number().int().min(0).max(30).optional(),
});
r.get(`${base}/mailboxes`, requireRole('admin'), async (req, res) => res.json({ items: await mailboxes.listMailboxes(req.org.id) }));
r.post(`${base}/mailboxes`, requireRole('admin'), async (req, res) => {
  const b = validate(mailboxSchema, req.body);
  if (b.website_id) await owned(req.org.id, 'websites', b.website_id, 'website');
  res.status(201).json(await mailboxes.saveMailbox(req.org.id, b, req.user));
});
r.put(`${base}/mailboxes/:id`, requireRole('admin'), async (req, res) => {
  const b = validate(mailboxSchema, req.body);
  if (b.website_id) await owned(req.org.id, 'websites', b.website_id, 'website');
  res.json(await mailboxes.saveMailbox(req.org.id, b, req.user, req.params.id));
});
r.patch(`${base}/mailboxes/:id`, requireRole('admin'), async (req, res) => res.json(await mailboxes.setMailboxActive(req.org.id, req.params.id, validate(z.object({ is_active: z.boolean() }), req.body).is_active)));
r.post(`${base}/mailboxes/:id/check`, requireRole('admin'), async (req, res) => {
  if (!(await hit(`mailcheck:${req.params.id}`, 20)).ok) throw new AppError(429, 'rate_limited', 'Checking too often. Try again in a few minutes.');
  res.json(await mailboxes.checkMailboxNow(req.org.id, req.params.id));
});
// Won sales back to the ads: Google Ads conversions file and Meta Pixels (Conversions API). Tokens are write-only.
r.get(`${base}/ad-conversions`, requireRole('admin'), async (req, res) => res.json(await adconv.overview(req.org.id)));
r.put(`${base}/ad-conversions/google`, requireRole('admin'), async (req, res) => {
  const b = validate(z.object({ conversion_name: z.string().max(100).optional(), currency: z.string().regex(/^[A-Za-z]{3}$/, 'Use a 3-letter currency code like LKR').optional(), new_link: z.boolean().optional() }), req.body);
  res.json(await adconv.saveGoogle(req.org.id, { ...b, newLink: b.new_link }, req.user));
});
r.delete(`${base}/ad-conversions/google`, requireRole('admin'), async (req, res) => { await adconv.deleteGoogle(req.org.id, req.user); res.json({ ok: true }); });
const pixelSchema = z.object({ website_id: z.string().max(36).optional().nullable(), pixel_id: z.string().max(30).optional(), access_token: z.string().max(1000).optional() });
r.post(`${base}/ad-conversions/pixels`, requireRole('admin'), async (req, res) => res.status(201).json({ id: await adconv.savePixel(req.org.id, validate(pixelSchema, req.body), req.user) }));
r.put(`${base}/ad-conversions/pixels/:id`, requireRole('admin'), async (req, res) => res.json({ id: await adconv.savePixel(req.org.id, validate(pixelSchema, req.body), req.user, req.params.id) }));
r.delete(`${base}/ad-conversions/pixels/:id`, requireRole('admin'), async (req, res) => { await adconv.deletePixel(req.org.id, req.params.id, req.user); res.json({ ok: true }); });
r.post(`${base}/ad-conversions/pixels/:id/test`, requireRole('admin'), async (req, res) => res.json(await adconv.testPixel(req.org.id, req.params.id, validate(z.object({ test_code: z.string().max(40) }), req.body).test_code)));
// WhatsApp numbers (Meta WhatsApp Cloud API). Token and app secret are write-only.
const waSchema = z.object({
  website_id: z.string().max(36).optional(), phone_number_id: z.string().max(30).optional(), waba_id: z.string().max(30).regex(/^\d*$/, 'The WhatsApp Business Account ID is digits only').optional(),
  access_token: z.string().max(1000).optional(), app_secret: z.string().max(200).optional(),
});
r.get(`${base}/whatsapp`, requireRole('admin'), async (req, res) => res.json({ items: await whatsapp.listNumbers(req.org.id), webhook_url: whatsapp.webhookUrl(), available: (await getEntitlements(req.org.id)).features.has('whatsapp') }));
r.post(`${base}/whatsapp`, requireRole('admin'), requireFeature('whatsapp'), async (req, res) => res.status(201).json(await whatsapp.saveNumber(req.org.id, validate(waSchema, req.body), req.user)));
r.put(`${base}/whatsapp/:id`, requireRole('admin'), requireFeature('whatsapp'), async (req, res) => res.json(await whatsapp.saveNumber(req.org.id, validate(waSchema, req.body), req.user, req.params.id)));
r.patch(`${base}/whatsapp/:id`, requireRole('admin'), async (req, res) => res.json(await whatsapp.setNumberActive(req.org.id, req.params.id, validate(z.object({ is_active: z.boolean() }), req.body).is_active)));
// WhatsApp calls: ringing now, answer (the browser's WebRTC answer), hang up; calls on / off per number at Meta.
r.get(`${base}/wa-calls/ringing`, async (req, res) => res.json({ calls: await wacalls.ringing(req.org.id) }));
r.post(`${base}/wa-calls/:id/answer`, async (req, res) => res.json({ call: await wacalls.answer(req.org.id, req.user, req.params.id, validate(z.object({ sdp: z.string().min(10).max(20000) }), req.body).sdp) }));
r.post(`${base}/wa-calls/:id/hangup`, async (req, res) => res.json({ call: await wacalls.hangup(req.org.id, req.user, req.params.id) }));
r.get(`${base}/whatsapp/:id/calling`, requireRole('admin'), async (req, res) => res.json(await wacalls.callingState(req.org.id, req.params.id)));
r.put(`${base}/whatsapp/:id/calling`, requireRole('admin'), requireFeature('whatsapp'), async (req, res) => res.json(await wacalls.setCalling(req.org.id, req.params.id, validate(z.object({ on: z.boolean() }), req.body).on, req.user)));
r.delete(`${base}/whatsapp/:id`, requireRole('admin'), async (req, res) => { await whatsapp.deleteNumber(req.org.id, req.params.id, req.user); res.json({ ok: true }); });
// Facebook Pages (Messenger + linked Instagram account). Same plan feature as WhatsApp. Page token and app secret are write-only.
const metaSchema = z.object({
  website_id: z.string().max(36).optional(), page_id: z.string().max(30).regex(/^\d*$/, 'The Page ID is digits only').optional(),
  page_token: z.string().max(1000).optional(), app_secret: z.string().max(200).optional(),
  messenger_enabled: z.boolean().optional(), instagram_enabled: z.boolean().optional(),
});
r.get(`${base}/meta-pages`, requireRole('admin'), async (req, res) => res.json({ items: await metamsg.listPages(req.org.id), webhook_url: metamsg.webhookUrl(), available: (await getEntitlements(req.org.id)).features.has('whatsapp') }));
r.post(`${base}/meta-pages`, requireRole('admin'), requireFeature('whatsapp'), async (req, res) => res.status(201).json(await metamsg.savePage(req.org.id, validate(metaSchema, req.body), req.user)));
r.put(`${base}/meta-pages/:id`, requireRole('admin'), requireFeature('whatsapp'), async (req, res) => res.json(await metamsg.savePage(req.org.id, validate(metaSchema, req.body), req.user, req.params.id)));
r.patch(`${base}/meta-pages/:id`, requireRole('admin'), async (req, res) => res.json(await metamsg.setPageActive(req.org.id, req.params.id, validate(z.object({ is_active: z.boolean() }), req.body).is_active)));
r.delete(`${base}/meta-pages/:id`, requireRole('admin'), async (req, res) => { await metamsg.deletePage(req.org.id, req.params.id, req.user); res.json({ ok: true }); });

// WhatsApp marketing campaigns (approved Meta templates to CRM contacts). Same plan feature as WhatsApp.
const campaignSchema = z.object({
  name: z.string().max(200), integration_id: z.string().max(36), template_name: z.string().max(512), template_language: z.string().max(20),
  variables: z.array(z.string().max(500)).max(20).optional(), header_image_url: z.string().max(1000).optional().nullable(),
  tags: z.array(z.string().max(50)).max(20).optional(), website_id: z.string().max(36).optional().nullable(),
  website_ids: z.array(z.string().max(36)).max(50).optional(), stages: z.array(z.string().max(20)).max(10).optional(),
  sources: z.array(z.string().max(20)).max(20).optional(), exclude: z.array(z.string().max(36)).max(20000).optional(),
  pages: z.array(z.string().max(500)).max(50).optional(), words: z.array(z.string().max(60)).max(20).optional(),
  send: z.enum(['now', 'schedule', 'draft']).optional(), scheduled_at: z.string().max(40).optional().nullable(), consent: z.boolean().optional(),
});
const templateSchema = z.object({
  integration_id: z.string().max(36), name: z.string().max(512), language: z.string().max(20).optional(), category: z.enum(['MARKETING', 'UTILITY']).optional(),
  body: z.string().max(1100), examples: z.array(z.string().max(200)).max(20).optional(), header_text: z.string().max(80).optional().nullable(),
  footer: z.string().max(80).optional().nullable(), button_text: z.string().max(40).optional().nullable(), button_url: z.string().max(1000).optional().nullable(),
});
const waNumbers = async (orgId) => (await whatsapp.listNumbers(orgId)).map((n) => ({ id: n.id, display_phone: n.display_phone, verified_name: n.verified_name, website_name: n.website_name, is_active: n.is_active, has_waba: !!n.waba_id }));
r.get(`${base}/wa-campaigns`, requireRole('manager'), async (req, res) => res.json({ items: await wacampaigns.listCampaigns(req.org.id), numbers: await waNumbers(req.org.id), available: (await getEntitlements(req.org.id)).features.has('whatsapp') }));
r.get(`${base}/wa-campaigns/:id`, requireRole('manager'), async (req, res) => res.json(await wacampaigns.getCampaign(req.org.id, req.params.id)));
r.post(`${base}/wa-campaigns`, requireRole('manager'), requireFeature('whatsapp'), async (req, res) => res.status(201).json(await wacampaigns.createCampaign(req.org.id, validate(campaignSchema, req.body), req.user)));
r.post(`${base}/wa-campaigns/audience`, requireRole('manager'), async (req, res) => {
  const b = validate(z.object({ tags: z.array(z.string().max(50)).max(20).optional(), website_id: z.string().max(36).optional().nullable(),
    website_ids: z.array(z.string().max(36)).max(50).optional(), stages: z.array(z.string().max(20)).max(10).optional(), sources: z.array(z.string().max(20)).max(20).optional(),
    pages: z.array(z.string().max(500)).max(50).optional(), words: z.array(z.string().max(60)).max(20).optional() }), req.body);
  // Everyone matching the filters (before any unticking), so the list can be reviewed before the campaign is created.
  const people = await wacampaigns.buildAudience(req.org.id, b);
  // Pages these people opened, most common first, for the "Pages they visited" buttons.
  const pageN = {}; for (const p of people) for (const pg of p.pages) pageN[pg] = (pageN[pg] || 0) + 1;
  const top = Object.entries(pageN).sort((x, y) => y[1] - x[1]).slice(0, 40).map(([pg]) => pg);
  const titles = await interests.pageTitles(req.org.id, top);
  const sites = Object.fromEntries((await db('websites').where({ org_id: req.org.id }).select('id', 'name')).map((w) => [w.id, w.name]));
  res.json({ count: people.length, sample: people.slice(0, 5).map((p) => ({ name: p.name, phone: `+${p.phone}` })),
    people: people.slice(0, 5000).map((p) => ({ id: p.contact_id, name: p.name, phone: `+${p.phone}`, website_id: sites[p.website_id] ? p.website_id : null, website: sites[p.website_id] || null, stage: p.stage, source: p.source, pages: p.pages.filter((pg) => pageN[pg]) })),
    pages: top.map((pg) => ({ page: pg, title: titles[pg] || null, count: pageN[pg] })) });
});
r.post(`${base}/wa-campaigns/:id/:action(start|pause|resume|cancel)`, requireRole('manager'), requireFeature('whatsapp'), async (req, res) => {
  res.json(req.params.action === 'start' ? await wacampaigns.startCampaign(req.org.id, req.params.id) : await wacampaigns.setCampaignState(req.org.id, req.params.id, req.params.action));
});
r.delete(`${base}/wa-campaigns/:id`, requireRole('manager'), async (req, res) => { await wacampaigns.deleteCampaign(req.org.id, req.params.id); res.json({ ok: true }); });
// SMS campaigns through the workspace's e-SMS.lk account.
const audFilters = { website_ids: z.array(z.string().max(36)).max(50).optional(), stages: z.array(z.string().max(20)).max(10).optional(), sources: z.array(z.string().max(20)).max(20).optional(),
  tags: z.array(z.string().max(50)).max(20).optional(), exclude: z.array(z.string().max(36)).max(20000).optional() };
const siteNamesOf = async (orgId) => Object.fromEntries((await db('websites').where({ org_id: orgId }).select('id', 'name')).map((w) => [w.id, w.name]));
const audiencePeople = (people, sites, key) => people.slice(0, 5000).map((p) => ({ id: p.contact_id, name: p.name, [key]: key === 'phone' ? `+${p.phone}` : p.email, website_id: sites[p.website_id] ? p.website_id : null, website: sites[p.website_id] || null, stage: p.stage, source: p.source }));
r.get(`${base}/sms`, requireRole('manager'), async (req, res) => res.json({ account: await smsCampaigns.status(req.org.id), items: await smsCampaigns.list(req.org.id) }));
r.put(`${base}/sms/account`, requireRole('admin'), async (req, res) => res.json({ account: await smsCampaigns.connect(req.org.id, validate(z.object({ token: z.string().min(1).max(500) }), req.body), req.user) }));
r.delete(`${base}/sms/account`, requireRole('admin'), async (req, res) => { await smsCampaigns.disconnect(req.org.id, req.user); res.json({ ok: true }); });
r.post(`${base}/sms/audience`, requireRole('manager'), async (req, res) => {
  const people = await smsCampaigns.audience(req.org.id, validate(z.object(audFilters), req.body));
  res.json({ count: people.length, people: audiencePeople(people, await siteNamesOf(req.org.id), 'phone') });
});
r.post(`${base}/sms/estimate`, requireRole('manager'), async (req, res) => {
  const b = validate(z.object({ message: z.string().max(1600), ...audFilters }), req.body);
  const people = await smsCampaigns.audience(req.org.id, b);
  res.json(await smsCampaigns.estimate(req.org.id, { message: b.message, phones: people.map((p) => p.phone) }));
});
r.post(`${base}/sms/campaigns`, requireRole('manager'), async (req, res) => {
  const b = validate(z.object({ name: z.string().max(200).optional(), sender_id: z.string().min(1).max(20), message: z.string().min(1).max(1600), ...audFilters }), req.body);
  res.status(201).json(await smsCampaigns.send(req.org.id, b, req.user));
});
// Email marketing campaigns from a connected mailbox.
const emailAud = { ...audFilters, contact_ids: z.array(z.string().max(36)).max(5000).optional(), proven: z.boolean().optional() };
const emailCampaignSchema = z.object({ name: z.string().max(200).optional(), mailbox_id: z.string().min(1).max(36), subject: z.string().min(1).max(300), body: z.string().min(1).max(100000),
  per_hour: z.number().int().min(10).max(1000).optional(), start: z.boolean().optional(), ...emailAud });
r.get(`${base}/email-campaigns`, requireRole('manager'), async (req, res) => res.json({ items: await emailCampaigns.listCampaigns(req.org.id),
  mailboxes: (await mailboxes.listMailboxes(req.org.id)).filter((m) => m.is_active).map((m) => ({ id: m.id, email: m.email, display_name: m.display_name || null, website_name: m.website_name })) }));
r.get(`${base}/email-campaigns/:id`, requireRole('manager'), async (req, res) => res.json(await emailCampaigns.getCampaign(req.org.id, req.params.id)));
r.post(`${base}/email-campaigns/audience`, requireRole('manager'), async (req, res) => {
  const people = await emailCampaigns.buildAudience(req.org.id, validate(z.object(emailAud), req.body));
  res.json({ count: people.length, people: audiencePeople(people, await siteNamesOf(req.org.id), 'email') });
});
r.post(`${base}/email-campaigns/test`, requireRole('manager'), async (req, res) => res.json(await emailCampaigns.sendTest(req.org.id,
  validate(z.object({ mailbox_id: z.string().min(1).max(36), subject: z.string().min(1).max(300), body: z.string().min(1).max(100000), to: z.string().max(320) }).passthrough(), req.body))));
r.post(`${base}/email-campaigns`, requireRole('manager'), async (req, res) => res.status(201).json(await emailCampaigns.createCampaign(req.org.id, validate(emailCampaignSchema, req.body), req.user)));
r.post(`${base}/email-campaigns/:id/:action(start|pause|resume|cancel)`, requireRole('manager'), async (req, res) => {
  res.json(req.params.action === 'start' ? await emailCampaigns.startCampaign(req.org.id, req.params.id) : await emailCampaigns.setCampaignState(req.org.id, req.params.id, req.params.action));
});
r.delete(`${base}/email-campaigns/:id`, requireRole('manager'), async (req, res) => { await emailCampaigns.deleteCampaign(req.org.id, req.params.id); res.json({ ok: true }); });
// Lead finder: Sri Lankan businesses from OpenStreetMap / Google Places, their published contact email read from their website.
r.get(`${base}/lead-finder`, requireRole('manager'), async (req, res) => res.json(await leadFinder.overview(req.org.id)));
r.get(`${base}/lead-finder/leads`, requireRole('manager'), async (req, res) => res.json({ items: await leadFinder.listLeads(req.org.id, {
  search_id: req.query.search_id ? String(req.query.search_id) : undefined, status: ['new', 'added', 'ignored'].includes(req.query.status) ? req.query.status : undefined,
  has_email: req.query.has_email === '1', q: req.query.q ? String(req.query.q).slice(0, 100) : undefined }) }));
r.put(`${base}/lead-finder/google`, requireRole('admin'), async (req, res) => res.json(await leadFinder.setGoogleKey(req.org.id, validate(z.object({ key: z.string().max(200) }), req.body).key, req.user)));
r.post(`${base}/lead-finder/searches`, requireRole('manager'), async (req, res) => res.status(201).json(await leadFinder.createSearch(req.org.id,
  validate(z.object({ category: z.string().max(40), area: z.string().max(10), source: z.string().max(20), keyword: z.string().max(120).optional() }), req.body), req.user)));
r.post(`${base}/lead-finder/searches/:id/:action(pause|resume|delete)`, requireRole('manager'), async (req, res) => res.json(await leadFinder.setSearchState(req.org.id, req.params.id, req.params.action)));
r.post(`${base}/lead-finder/leads/:action(add|ignore|restore)`, requireRole('manager'), async (req, res) => {
  const b = validate(z.object({ ids: z.array(z.string().max(36)).min(1).max(1000), website_id: z.string().max(36).optional().nullable() }), req.body);
  if (req.params.action !== 'add') return res.json(await leadFinder.setLeadStatus(req.org.id, b.ids, req.params.action === 'ignore' ? 'ignored' : 'new'));
  if (b.website_id) await owned(req.org.id, 'websites', b.website_id, 'website');
  res.json(await leadFinder.addToContacts(req.org.id, b.ids, { website_id: b.website_id || null }));
});
// Lead finder → email campaign: the ticked businesses that have an email become contacts; their contact ids are the campaign's audience.
r.post(`${base}/lead-finder/leads/email`, requireRole('manager'), async (req, res) => {
  const b = validate(z.object({ ids: z.array(z.string().max(36)).min(1).max(1000), website_id: z.string().max(36).optional().nullable() }), req.body);
  if (b.website_id) await owned(req.org.id, 'websites', b.website_id, 'website');
  const withEmail = (await db('found_leads').where({ org_id: req.org.id }).whereIn('id', b.ids).whereNotNull('emails').where('emails', '<>', '[]').select('id')).map((l) => l.id);
  if (!withEmail.length) throw new AppError(400, 'no_email', 'None of the ticked businesses has an email address yet.');
  const r = await leadFinder.addToContacts(req.org.id, withEmail, { website_id: b.website_id || null });
  const contactIds = [...new Set((await db('found_leads').where({ org_id: req.org.id }).whereIn('id', withEmail).whereNotNull('contact_id').select('contact_id')).map((l) => l.contact_id))];
  res.json({ ...r, contact_ids: contactIds, without_email: b.ids.length - withEmail.length });
});
// Lead autopilot: searches for new businesses and emails each one that publishes an address, through Amazon SES (own dashboard).
const autopilotSchema = z.object({ name: z.string().max(200).optional(), categories: z.array(z.string().max(40)).min(1).max(30), areas: z.array(z.string().max(10)).min(1).max(30),
  source: z.string().max(20), keyword: z.string().max(120).optional().nullable(), mailbox_id: z.string().min(1).max(36), website_id: z.string().max(36).optional().nullable(),
  design: z.string().max(40).optional().nullable(), subject: z.string().min(1).max(300), body: z.string().min(1).max(100000),
  per_day: z.number().int().min(10).max(5000).optional(), per_hour: z.number().int().min(10).max(1000).optional(), repeat_days: z.number().int().min(7).max(180).optional(), use_manual: z.boolean().optional(), web_leads: z.string().max(36).nullable().optional(), web_leads_all: z.boolean().optional(), start: z.boolean().optional() });
r.get(`${base}/lead-autopilot`, requireRole('manager'), async (req, res) => res.json(await autopilot.overview(req.org.id)));
r.post(`${base}/lead-autopilot`, requireRole('manager'), async (req, res) => res.status(201).json(await autopilot.createAutopilot(req.org.id, validate(autopilotSchema, req.body), req.user)));
r.get(`${base}/lead-autopilot/:id`, requireRole('manager'), async (req, res) => res.json(await autopilot.getAutopilot(req.org.id, req.params.id)));
r.put(`${base}/lead-autopilot/:id`, requireRole('manager'), async (req, res) => res.json(await autopilot.updateAutopilot(req.org.id, req.params.id, validate(autopilotSchema, req.body), req.user)));
r.get(`${base}/lead-autopilot/:id/activity`, requireRole('manager'), async (req, res) => res.json({ items: await autopilot.activity(req.org.id, req.params.id,
  { filter: ['emailed', 'skipped', 'no_email', 'reading'].includes(req.query.filter) ? req.query.filter : '' }) }));
r.post(`${base}/lead-autopilot/:id/:action(pause|resume|run|delete)`, requireRole('manager'), async (req, res) => res.json(await autopilot.setAutopilotState(req.org.id, req.params.id, req.params.action, req.user)));
// Email verifier: check addresses before emailing them (Lead autopilot emails verified addresses only).
r.get(`${base}/email-verifier`, requireRole('manager'), async (req, res) => res.json({ items: await verifier.listLists(req.org.id) }));
r.post(`${base}/email-verifier`, requireRole('manager'), async (req, res) => res.status(201).json(await verifier.createList(req.org.id, validate(z.object({ name: z.string().max(200).optional(),
  text: z.string().max(1000000).optional(), source: z.enum(['paste', 'lead_finder', 'contacts']).optional(), ids: z.array(z.string().max(36)).max(verifier.MAX_LIST).optional() }), req.body), req.user)));
r.post(`${base}/email-verifier/check`, requireRole('manager'), async (req, res) => res.json(await verifier.checkOne(validate(z.object({ email: z.string().max(254) }), req.body).email)));
r.get(`${base}/email-verifier/:id`, requireRole('manager'), async (req, res) => res.json(await verifier.getList(req.org.id, req.params.id,
  { filter: ['valid', 'invalid', 'risky', 'unknown', 'pending'].includes(req.query.filter) ? req.query.filter : '', limit: req.query.all ? verifier.MAX_LIST : 2000 })));
r.post(`${base}/email-verifier/:id/:action(recheck|delete)`, requireRole('manager'), async (req, res) => res.json(await verifier.setListState(req.org.id, req.params.id, req.params.action, req.user)));
r.get(`${base}/wa-templates`, requireRole('manager'), async (req, res) => res.json({ items: await wacampaigns.listTemplates(req.org.id, String(req.query.integration_id || '')) }));
r.post(`${base}/wa-templates`, requireRole('manager'), requireFeature('whatsapp'), async (req, res) => res.status(201).json(await wacampaigns.createTemplate(req.org.id, validate(templateSchema, req.body), req.user)));
r.post(`${base}/contacts/import`, requireRole('manager'), async (req, res) => {
  const b = validate(z.object({ text: z.string().max(400000), tags: z.array(z.string().max(50)).max(10).optional(), website_id: z.string().max(36).optional().nullable() }), req.body);
  if (b.website_id) await owned(req.org.id, 'websites', b.website_id, 'website');
  res.json(await wacampaigns.importContacts(req.org.id, { text: b.text, tags: b.tags || [], website_id: b.website_id || null }));
});
r.delete(`${base}/mailboxes/:id`, requireRole('admin'), async (req, res) => { await mailboxes.deleteMailbox(req.org.id, req.params.id, req.user); res.json({ ok: true }); });

collection('integrations', 'integrations', {
  minRole: 'admin', json: ['config'], refs: { website_id: 'websites' },
  listFilter: (q) => q.whereNotIn('type', ['telegram', 'email_smtp', 'email_ses', 'email_inbox', 'whatsapp_cloud', 'meta_page', 'google_meet', 'erp', 'esms', 'google_places']),
  serialize: (i) => ({ ...i, config: telegram.maskConfig(i.config) }),
  schema: z.object({ type: z.enum(['whatsapp', 'shopify', 'woocommerce', 'slack', 'zapier', 'messenger', 'email']), website_id: z.string().nullable().optional(), config: z.record(z.any()).optional(), is_active: z.boolean().optional() }),
  prepare: async (req, b) => {
    const ent = await getEntitlements(req.org.id);
    const need = { whatsapp: 'whatsapp', shopify: 'ecommerce', woocommerce: 'ecommerce', messenger: 'advanced_integrations' }[b.type];
    if (need && !ent.features.has(need)) throw new AppError(402, 'feature_unavailable', `The ${b.type} integration requires a higher plan.`, { feature: need, upgrade_url: '/app#/billing' });
    return b;
  },
});

// Webhooks (secret generated server-side)
r.get(`${base}/webhooks`, requireRole('admin'), async (req, res) => res.json({ events: WEBHOOK_EVENTS, items: (await db('webhooks').where({ org_id: req.org.id })).map((w) => ({ ...w, events: fromJson(w.events, []), is_active: !!w.is_active })) }));
r.post(`${base}/webhooks`, requireRole('admin'), requireFeature('webhooks'), async (req, res) => {
  const b = validate(z.object({ url: z.string().url().max(1000).refine((u) => config.isProd ? u.startsWith('https://') : true, 'HTTPS required'), events: z.array(z.string()).max(20).optional() }), req.body);
  await assertCanAdd(req.org.id, 'max_webhooks', await count('webhooks', req.org.id));
  const row = { id: uuid(), org_id: req.org.id, url: b.url, events: toJson(b.events || []), secret: `whsec_${randomString(32)}`, created_at: now() };
  await db('webhooks').insert(row);
  res.status(201).json({ item: { ...row, events: b.events || [] } });
});
r.delete(`${base}/webhooks/:id`, requireRole('admin'), async (req, res) => {
  if (!await db('webhooks').where({ id: req.params.id, org_id: req.org.id }).delete()) throw notFound();
  res.json({ ok: true });
});

// API keys (shown once)
r.get(`${base}/api-keys`, requireRole('admin'), async (req, res) => res.json({ items: await db('api_keys').where({ org_id: req.org.id }).whereNull('revoked_at').select('id', 'name', 'prefix', 'last_used_at', 'created_at') }));
r.post(`${base}/api-keys`, requireRole('admin'), requireFeature('api_access'), async (req, res) => {
  const b = validate(z.object({ name: z.string().min(1).max(100) }), req.body);
  const key = `alk_${randomString(40)}`;
  const row = { id: uuid(), org_id: req.org.id, name: b.name, prefix: key.slice(0, 10), key_hash: sha256(key), created_by: req.user.id, created_at: now() };
  await db('api_keys').insert(row);
  await audit({ orgId: req.org.id, actorId: req.user.id, action: 'api_key.created', targetType: 'api_key', targetId: row.id });
  res.status(201).json({ item: { id: row.id, name: row.name, prefix: row.prefix }, key });
});
r.delete(`${base}/api-keys/:id`, requireRole('admin'), async (req, res) => {
  if (!await db('api_keys').where({ id: req.params.id, org_id: req.org.id }).update({ revoked_at: now() })) throw notFound();
  await audit({ orgId: req.org.id, actorId: req.user.id, action: 'api_key.revoked', targetType: 'api_key', targetId: req.params.id });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ branding & white-label

r.put(`${base}/branding`, requireRole('admin'), async (req, res) => {
  const ent = await getEntitlements(req.org.id);
  const b = validate(z.object({ logo_url: z.string().max(500).optional(), brand_name: z.string().max(100).optional(), primary_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    powered_by_text: z.string().max(60).optional(), powered_by_url: z.string().max(300).optional(), dashboard_title: z.string().max(100).optional() }), req.body);
  if (!ent.features.has('custom_branding') && !ent.features.has('white_label')) throw new AppError(402, 'feature_unavailable', 'Custom branding requires the Business plan.', { feature: 'custom_branding', upgrade_url: '/app#/billing' });
  if (!ent.features.has('white_label')) { delete b.powered_by_text; delete b.powered_by_url; delete b.dashboard_title; }
  await db('organizations').where({ id: req.org.id }).update({ branding: toJson({ ...fromJson(req.org.branding, {}), ...b }) });
  res.json({ ok: true });
});
r.get(`${base}/domains`, requireRole('admin'), async (req, res) => res.json({ items: await db('custom_domains').where({ org_id: req.org.id }) }));
r.post(`${base}/domains`, requireRole('admin'), requireFeature('custom_domains'), async (req, res) => {
  const b = validate(z.object({ domain: z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i).max(255) }), req.body);
  const row = { id: uuid(), org_id: req.org.id, domain: b.domain.toLowerCase(), verification_token: `applantics-verify=${randomString(24)}`, created_at: now() };
  await db('custom_domains').insert(row);
  res.status(201).json({ item: row, instructions: `Add a TXT record on ${row.domain} with value "${row.verification_token}" and a CNAME pointing to ${new URL(config.appUrl).host}.` });
});
r.post(`${base}/domains/:id/verify`, requireRole('admin'), async (req, res) => {
  const d = await db('custom_domains').where({ id: req.params.id, org_id: req.org.id }).first();
  if (!d) throw notFound();
  const dns = await import('node:dns/promises');
  let ok = false;
  try { ok = (await dns.resolveTxt(d.domain)).flat().includes(d.verification_token); } catch { ok = false; }
  if (ok) await db('custom_domains').where({ id: d.id }).update({ verified_at: now() });
  res.json({ verified: ok });
});
r.delete(`${base}/domains/:id`, requireRole('admin'), async (req, res) => {
  if (!await db('custom_domains').where({ id: req.params.id, org_id: req.org.id }).delete()) throw notFound();
  res.json({ ok: true });
});

// ------------------------------------------------------------------ analytics

// ------------------------------------------------------------------ overview (dashboard home): live counts across all websites
r.get(`${base}/overview`, async (req, res) => {
  const orgId = req.org.id;
  const since = !Number.isNaN(Date.parse(req.query.since)) ? new Date(req.query.since).toISOString() : new Date(Date.now() - 86400000).toISOString(); // the browser's local midnight
  const week = new Date(Date.parse(since) - 6 * 86400000).toISOString();
  const conv = () => chat.conversationScope(db('conversations as c'), orgId, { ...req.member, user_id: req.user.id });
  const n = async (q) => Number((await q.count({ k: '*' }).first()).k);
  const tgAssigned = db('telegram_assignments').where({ org_id: orgId }).select('conversation_id');

  const [open, pending, unassigned, newToday, resolvedToday, frt] = await Promise.all([
    n(conv().where('c.status', 'open')),
    n(conv().where('c.status', 'pending')),
    n(conv().where('c.status', 'open').whereNull('c.assigned_user_id').whereNotIn('c.id', tgAssigned)),
    n(conv().where('c.created_at', '>=', since)),
    n(conv().where('c.status', 'closed').where('c.closed_at', '>=', since)),
    conv().where('c.created_at', '>=', since).whereNotNull('c.first_response_at').select('c.created_at', 'c.first_response_at'),
  ]);
  const frtSecs = frt.map((r) => (Date.parse(r.first_response_at) - Date.parse(r.created_at)) / 1000).filter((s) => s >= 0);
  const avgFirstResponse = frtSecs.length ? Math.round(frtSecs.reduce((a, b) => a + b, 0) / frtSecs.length) : null;

  // Waiting for a reply: open chats whose latest message is from the visitor, longest wait first.
  const lastMsgs = await db('messages as m').join(conv().where('c.status', 'open').select('c.id').as('o'), 'o.id', 'm.conversation_id')
    .where('m.is_internal_note', false).whereIn('m.sender_type', ['visitor', 'agent'])
    .select('m.conversation_id', 'm.sender_type', 'm.created_at', 'm.body').orderBy('m.created_at', 'asc');
  const latest = new Map(); for (const m of lastMsgs) latest.set(m.conversation_id, m);
  const waitingIds = [...latest.values()].filter((m) => m.sender_type === 'visitor').sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(0, 8);
  const wrows = waitingIds.length ? await db('conversations as c').leftJoin('visitors as v', 'v.id', 'c.visitor_id').leftJoin('websites as w', 'w.id', 'c.website_id').leftJoin('users as u', 'u.id', 'c.assigned_user_id')
    .leftJoin('telegram_assignments as ta', 'ta.conversation_id', 'c.id').whereIn('c.id', waitingIds.map((m) => m.conversation_id))
    .select('c.id', 'v.name as visitor_name', 'v.email as visitor_email', 'v.phone as visitor_phone', 'w.name as website_name', 'u.name as assignee_name', 'ta.tg_name as tg_assignee') : [];
  const byId = Object.fromEntries(wrows.map((w) => [w.id, w]));
  const waiting = waitingIds.map((m) => ({ ...byId[m.conversation_id], since: m.created_at, preview: String(m.body || '').slice(0, 90) }));

  // Per website.
  const sites = await db('websites').where({ org_id: orgId }).select('id', 'name', 'url', 'installed_at', 'is_active');
  const perSite = async (field, q) => Object.fromEntries((await q.select(`c.${field} as id`).count({ k: '*' }).groupBy(`c.${field}`)).map((r) => [r.id, Number(r.k)]));
  const [openBySite, todayBySite] = await Promise.all([perSite('website_id', conv().where('c.status', 'open')), perSite('website_id', conv().where('c.created_at', '>=', since))]);
  const online = presence.orgVisitors(orgId);
  const websites = sites.map((w) => ({ ...w, open: openBySite[w.id] || 0, today: todayBySite[w.id] || 0, visitors_online: online.filter((v) => v.websiteId === w.id).length }));

  // Team (dashboard agents + Telegram members handling chats).
  const onlineIds = new Set(presence.onlineAgentIds(orgId));
  const members = await db('memberships as m').join('users as u', 'u.id', 'm.user_id').where({ 'm.org_id': orgId, 'm.status': 'active' }).select('m.user_id', 'm.role', 'm.availability', 'u.name', 'u.avatar_url');
  const loads = Object.fromEntries((await db('conversations').where({ org_id: orgId, status: 'open' }).whereNotNull('assigned_user_id').select('assigned_user_id as id').count({ k: '*' }).groupBy('assigned_user_id')).map((r) => [r.id, Number(r.k)]));
  const tgLoads = await db('telegram_assignments as ta').join('conversations as c', 'c.id', 'ta.conversation_id').where({ 'ta.org_id': orgId, 'c.status': 'open' })
    .select('ta.tg_name', 'ta.tg_username').count({ k: '*' }).groupBy('ta.tg_name', 'ta.tg_username');
  const team = [
    ...members.map((m) => ({ name: m.name, role: m.role, avatar_url: m.avatar_url, online: onlineIds.has(m.user_id) && m.availability === 'online', availability: m.availability, open_chats: loads[m.user_id] || 0, channel: 'dashboard' })),
    ...tgLoads.map((t) => ({ name: t.tg_name || `@${t.tg_username}`, role: 'telegram', online: null, open_chats: Number(t.k), channel: 'telegram' })),
  ];

  // Last 7 days, one bar per day.
  const days = [];
  for (let i = 6; i >= 0; i--) { const d0 = new Date(Date.parse(since) - i * 86400000); days.push({ from: d0.toISOString(), to: new Date(d0.getTime() + 86400000).toISOString() }); }
  const weekRows = await conv().where('c.created_at', '>=', week).select('c.created_at');
  const trend = days.map((d) => ({ from: d.from, value: weekRows.filter((r) => r.created_at >= d.from && r.created_at < d.to).length }));
  // The 7 days before, for the "vs last week" comparison.
  const prevWeek = await n(conv().where('c.created_at', '>=', new Date(Date.parse(week) - 7 * 86400000).toISOString()).where('c.created_at', '<', week));

  // Traffic sources, last 7 days: website visits and website chats (not email / WhatsApp / social inboxes) started, per source (organic, Google Ads, Facebook ads, social, direct…).
  const [visitRows, chatRows] = await Promise.all([
    db('visits').where({ org_id: orgId }).where('created_at', '>=', week).whereNot('source', 'bot').select('source').count({ k: '*' }).groupBy('source'),
    conv().where('c.created_at', '>=', week).whereNotNull('c.visitor_id').whereNotIn('c.channel', ['email', 'whatsapp', 'messenger', 'instagram', 'in_app']).select('c.source').count({ k: '*' }).groupBy('c.source'),
  ]);
  const sources = {};
  for (const r of visitRows) (sources[r.source || 'direct'] ||= { visits: 0, chats: 0 }).visits += Number(r.k);
  for (const r of chatRows) (sources[r.source || 'direct'] ||= { visits: 0, chats: 0 }).chats += Number(r.k);
  if (sources.ai) sources.ai.names = Object.fromEntries((await db('visits').where({ org_id: orgId, source: 'ai' }).where('created_at', '>=', week).select('source_detail').count({ k: '*' }).groupBy('source_detail').orderBy('k', 'desc'))
    .map((r) => [r.source_detail || 'Other AI', Number(r.k)])); // which AI assistant: ChatGPT, Gemini…

  res.json({
    stats: { open, pending, unassigned, new_today: newToday, resolved_today: resolvedToday, avg_first_response_secs: avgFirstResponse, visitors_online: online.length, agents_online: team.filter((t) => t.online).length },
    waiting, websites, team, trend, sources, prev_week: prevWeek,
  });
});

r.get(`${base}/analytics`, async (req, res) => {
  const ent = await getEntitlements(req.org.id);
  if (!ent.features.has('basic_reports') && !ent.features.has('advanced_reporting')) {
    return res.json({ limited: true, ...(await orgAnalytics(req.org.id, { features: new Set() }, { days: 7 })) });
  }
  const days = Math.min(Number(req.query.days) || 30, ent.features.has('advanced_reporting') ? 365 : 90);
  if (req.query.website_id) await owned(req.org.id, 'websites', req.query.website_id, 'website');
  res.json(await orgAnalytics(req.org.id, ent, { days, websiteId: req.query.website_id }));
});

// ------------------------------------------------------------------ billing

r.get(`${base}/billing`, async (req, res) => {
  const ent = await getEntitlements(req.org.id);
  const invoices = await db('invoices').where({ org_id: req.org.id }).orderBy('created_at', 'desc').limit(50);
  const payments = await db('payments').where({ org_id: req.org.id }).orderBy('created_at', 'desc').limit(50)
    .select('id', 'invoice_id', 'provider', 'amount', 'currency', 'status', 'refunded_amount', 'failure_reason', 'created_at');
  const scheduled = ent.subscription?.scheduled_plan_id ? await billing.getPlanById(ent.subscription.scheduled_plan_id) : null;
  res.json({
    entitlements: serializeEntitlements(ent), scheduled_plan: scheduled ? { code: scheduled.code, name: scheduled.name } : null,
    plans: await billing.listPublicPlans(), providers: availableProviders(),
    addons: (await db('addons').where({ is_active: true })).map((a) => ({ code: a.code, name: a.name, kind: a.kind, prices: fromJson(a.prices, {}) })),
    invoices: invoices.map((i) => ({ ...i, lines: fromJson(i.lines, []), action: undefined })), payments,
    billing_details: fromJson(req.org.billing_details, {}), default_currency: req.org.default_currency, trial_used: !!req.org.trial_used,
  });
});
const checkoutSchema = z.object({ plan_code: z.string(), interval: z.enum(['month', 'year', 'lifetime']).default('month'), currency: z.string().length(3).optional(),
  quantity: z.number().int().min(1).max(1000).optional(), coupon_code: z.string().max(50).optional(), provider: z.string().optional() });
r.post(`${base}/billing/quote`, requireRole('admin'), async (req, res) => {
  const b = validate(checkoutSchema, req.body);
  const q = await billing.quote(req.org.id, { planCode: b.plan_code, interval: b.interval, currency: b.currency, quantity: b.quantity, couponCode: b.coupon_code });
  res.json({ kind: q.kind, plan: q.plan.code, interval: q.interval, currency: q.currency, quantity: q.quantity, lines: q.lines, subtotal: q.subtotal, discount: q.discount, credit: q.credit, total: q.total, effective_at: q.effective_at || null });
});
r.post(`${base}/billing/checkout`, requireRole('admin'), async (req, res) => {
  const b = validate(checkoutSchema, req.body);
  const out = await billing.checkout(req.org.id, { planCode: b.plan_code, interval: b.interval, currency: b.currency, quantity: b.quantity, couponCode: b.coupon_code, provider: b.provider }, req.user, { returnUrl: '/app#/billing?paid=1' });
  res.json(out);
});
r.post(`${base}/billing/trial`, requireRole('admin'), async (req, res) => {
  const sub = await billing.startTrial(req.org.id, req.body?.plan_code, req.user);
  await orgs.advanceOnboarding(req.org.id, 'subscription', 9);
  res.json({ subscription: { id: sub.id, status: sub.status, trial_ends_at: sub.trial_ends_at } });
});
r.post(`${base}/billing/cancel`, requireRole('owner'), async (req, res) => { await billing.cancelSubscription(req.org.id, req.user, { immediate: !!req.body?.immediate }); res.json({ ok: true }); });
r.post(`${base}/billing/resume`, requireRole('admin'), async (req, res) => { await billing.resumeSubscription(req.org.id); res.json({ ok: true }); });
r.post(`${base}/billing/addons`, requireRole('admin'), async (req, res) => {
  const b = validate(z.object({ code: z.string(), quantity: z.number().int().min(1).max(100).default(1), provider: z.string().optional() }), req.body);
  res.json(await billing.purchaseAddon(req.org.id, b, req.user, { returnUrl: '/app#/billing?paid=1' }));
});
r.post(`${base}/billing/invoices/:id/pay`, requireRole('admin'), async (req, res) => {
  const inv = await db('invoices').where({ id: req.params.id, org_id: req.org.id }).first();
  if (!inv) throw notFound();
  res.json({ checkout: await billing.checkoutForInvoice(inv.id, req.body?.provider, req.user, '/app#/billing?paid=1') });
});
r.get(`${base}/billing/invoices/:id`, async (req, res) => {
  const inv = await db('invoices').where({ id: req.params.id, org_id: req.org.id }).first();
  if (!inv) throw notFound();
  res.json({ invoice: { ...inv, lines: fromJson(inv.lines, []), action: undefined }, organization: { name: req.org.name, billing_details: fromJson(req.org.billing_details, {}) } });
});

// ------------------------------------------------------------------ agency / reseller

r.get(`${base}/clients`, requireRole('admin'), async (req, res) => {
  if (!req.org.is_agency) throw forbidden('This workspace is not an agency.');
  const clients = await db('organizations').where({ parent_org_id: req.org.id }).whereNull('deleted_at');
  const out = [];
  for (const c of clients) {
    out.push({ id: c.id, name: c.name, slug: c.slug, lifecycle_status: c.lifecycle_status, client_limits: fromJson(c.client_limits, {}), created_at: c.created_at,
      websites: await count('websites', c.id), agents: await count('memberships', c.id), conversations_30d: Number((await db('conversations').where({ org_id: c.id }).where('created_at', '>=', new Date(Date.now() - 30 * 86400000).toISOString()).count({ c: '*' }).first()).c) });
  }
  res.json({ clients: out });
});
r.post(`${base}/clients`, requireRole('admin'), async (req, res) => {
  const b = validate(z.object({ name: z.string().min(1).max(200), client_limits: z.record(z.number().int().nonnegative().nullable()).optional() }), req.body);
  const client = await orgs.createClientWorkspace(req.org.id, b, req.user);
  res.status(201).json({ client: { id: client.id, name: client.name, slug: client.slug } });
});
r.patch(`${base}/clients/:clientId`, requireRole('admin'), async (req, res) => {
  const c = await db('organizations').where({ id: req.params.clientId, parent_org_id: req.org.id }).first();
  if (!c) throw notFound();
  const b = validate(z.object({ name: z.string().min(1).max(200).optional(), client_limits: z.record(z.number().int().nonnegative().nullable()).optional() }), req.body);
  await db('organizations').where({ id: c.id }).update({ ...(b.name ? { name: b.name } : {}), ...(b.client_limits ? { client_limits: toJson(b.client_limits) } : {}) });
  res.json({ ok: true });
});
r.post(`${base}/clients/:clientId/agents`, requireRole('admin'), async (req, res) => {
  const b = validate(z.object({ user_id: z.string(), role: z.enum(['admin', 'manager', 'agent']).default('agent') }), req.body);
  await orgs.assignAgentToClient(req.org.id, req.params.clientId, b.user_id, b.role);
  res.json({ ok: true });
});
r.delete(`${base}/clients/:clientId/agents/:userId`, requireRole('admin'), async (req, res) => {
  const c = await db('organizations').where({ id: req.params.clientId, parent_org_id: req.org.id }).first();
  if (!c) throw notFound();
  await db('memberships').where({ org_id: c.id, user_id: req.params.userId }).whereNot('role', 'owner').delete();
  res.json({ ok: true });
});

// ------------------------------------------------------------------ support centre (subscriber → platform)

r.get(`${base}/support/tickets`, async (req, res) => res.json({ tickets: await db('support_tickets').where({ org_id: req.org.id }).orderBy('created_at', 'desc') }));
r.post(`${base}/support/tickets`, async (req, res) => {
  const b = validate(z.object({ category: z.enum(support.TICKET_CATEGORIES), priority: z.enum(support.TICKET_PRIORITIES).optional(), subject: z.string().min(3).max(300), body: z.string().min(1).max(20000) }), req.body);
  const ent = await getEntitlements(req.org.id);
  if (b.priority === 'urgent' && !ent.features.has('priority_support')) b.priority = 'high';
  res.status(201).json({ ticket: await support.createTicket(req.org.id, req.user, b) });
});
r.get(`${base}/support/tickets/:id`, async (req, res) => res.json({ ticket: await support.ticketWithMessages(req.params.id, { orgId: req.org.id }) }));
r.post(`${base}/support/tickets/:id/replies`, async (req, res) => {
  await support.replyTicket(req.params.id, req.user, validate(z.object({ body: z.string().min(1).max(20000) }), req.body).body, { orgId: req.org.id });
  res.status(201).json({ ok: true });
});

// ------------------------------------------------------------------ notifications, audit, data

r.get(`${base}/notifications`, async (req, res) => res.json({ notifications: await listNotifications(req.user.id, req.org.id) }));
r.post(`${base}/notifications/read`, async (req, res) => {
  await db('notifications').where({ user_id: req.user.id }).whereNull('read_at').update({ read_at: now() });
  res.json({ ok: true });
});
function requireDashboardOrigin(req) {
  const origin = req.get('origin');
  if (origin && origin !== config.appUrl) throw forbidden('Cross-origin request rejected');
}
const pushSubscriptionSchema = z.object({
  endpoint: z.string().url().max(1000),
  keys: z.object({ p256dh: z.string().min(1).max(500), auth: z.string().min(1).max(500) }),
});
r.get(`${base}/push/config`, async (_req, res) => {
  res.json({ publicKey: webpush.publicPushKey(), enabled: !!webpush.publicPushKey() });
});
r.post(`${base}/push/subscriptions`, async (req, res) => {
  requireDashboardOrigin(req);
  if (!webpush.publicPushKey()) throw badRequest('Web Push is not configured');
  const b = validate(pushSubscriptionSchema, req.body);
  const id = await webpush.saveSubscription(req.org.id, req.user.id, b, req.get('user-agent'));
  res.status(201).json({ id, ok: true });
});
r.delete(`${base}/push/subscriptions`, async (req, res) => {
  requireDashboardOrigin(req);
  const endpoint = String(req.body?.endpoint || '');
  if (!endpoint) throw badRequest('Subscription endpoint is required');
  await webpush.removeSubscription(req.org.id, req.user.id, endpoint);
  res.json({ ok: true });
});
r.patch(`${base}/push/preferences`, async (req, res) => {
  requireDashboardOrigin(req);
  const b = validate(z.object({ web_push: z.boolean().optional(), new_messages: z.boolean().optional(), unassigned_only: z.boolean().optional(),
    chat_assigned: z.boolean().optional(), task_due: z.boolean().optional(), connection_problem: z.boolean().optional(), account: z.boolean().optional() }), req.body);
  const row = await db('memberships').where({ org_id: req.org.id, user_id: req.user.id }).first();
  if (!row) throw notFound();
  const prefs = { ...fromJson(row.notification_preferences, {}), ...b };
  await db('memberships').where({ id: row.id }).update({ notification_preferences: toJson(prefs), updated_at: now() });
  res.json({ preferences: prefs });
});
r.get(`${base}/push/preferences`, async (req, res) => {
  const row = await db('memberships').where({ org_id: req.org.id, user_id: req.user.id }).first();
  res.json({ preferences: row ? { ...webpush.PREF_DEFAULTS, ...fromJson(row.notification_preferences, {}) } : {} });
});
r.get(`${base}/push/devices`, async (req, res) => res.json({ devices: await webpush.listDevices(req.org.id, req.user.id) }));
r.delete(`${base}/push/devices/:id`, async (req, res) => {
  requireDashboardOrigin(req);
  await webpush.removeDevice(req.org.id, req.user.id, req.params.id);
  await audit({ orgId: req.org.id, actorId: req.user.id, action: 'push.device_removed', targetType: 'push_subscription', targetId: req.params.id });
  res.json({ ok: true });
});
r.post(`${base}/push/test`, async (req, res) => {
  requireDashboardOrigin(req);
  res.json(await webpush.sendPushTest(req.org.id, req.user.id));
});
r.get(`${base}/push/delivery-log`, requireRole('admin'), async (req, res) => {
  const rows = await db('push_delivery_logs as l')
    .leftJoin('users as u', 'u.id', 'l.user_id')
    .leftJoin('conversations as c', 'c.id', 'l.conversation_id')
    .where('l.org_id', req.org.id).orderBy('l.created_at', 'desc').limit(200)
    .select('l.*', 'u.name as agent_name', 'c.subject as conversation_subject');
  res.json({ log: rows });
});
r.get(`${base}/audit-logs`, requireRole('admin'), async (req, res) => {
  const rows = await db('audit_logs as a').leftJoin('users as u', 'u.id', 'a.actor_user_id').where('a.org_id', req.org.id).orderBy('a.created_at', 'desc').limit(200).select('a.*', 'u.name as actor_name');
  res.json({ logs: rows.map((l) => ({ ...l, meta: fromJson(l.meta) })) });
});
r.get(`${base}/export`, requireRole('owner'), async (req, res) => {
  await audit({ orgId: req.org.id, actorId: req.user.id, action: 'organization.exported' });
  res.set('Content-Disposition', `attachment; filename="${req.org.slug}-export.json"`);
  res.json(await exportOrganization(req.org.id));
});
r.post(`${base}/delete`, requireRole('owner'), async (req, res) => {
  if (req.body?.confirm !== req.org.slug) throw badRequest(`Type the workspace slug "${req.org.slug}" to confirm.`);
  res.json({ scheduled_deletion_at: await requestDeletion(req.org.id, req.user) });
});
r.post(`${base}/delete/cancel`, requireRole('owner'), async (req, res) => { await cancelDeletion(req.org.id, req.user); res.json({ ok: true }); });

// members list for pickers (lightweight)
r.get(`${base}/members/me`, async (req, res) => res.json({ user: publicUser(req.user), role: req.member.role }));

export default r;
