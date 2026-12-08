import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid, randomString, sha256, slugify } from '../lib/crypto.js';
import { addDays, clock } from '../lib/clock.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { sendMail } from '../lib/mailer.js';
import { config } from '../config.js';
import { getSetting } from '../lib/settings.js';
import { assertCanAdd, getEntitlements } from './entitlements.js';
import { notifyOrgAdmins } from './notifications.js';

export const ROLES = ['owner', 'admin', 'manager', 'agent'];
export const ROLE_RANK = { agent: 1, manager: 2, admin: 3, owner: 4 };

export const LIFECYCLE = ['registered', 'email_verification_pending', 'onboarding', 'trial_active', 'subscription_active', 'payment_overdue',
  'grace_period', 'suspended', 'cancelled', 'expired', 'scheduled_for_deletion', 'deleted'];

export async function setLifecycle(orgId, status, meta = {}, trx = db) {
  if (!LIFECYCLE.includes(status)) throw new Error(`bad lifecycle ${status}`);
  const org = await trx('organizations').where({ id: orgId }).first();
  if (!org || org.lifecycle_status === status) return;
  await trx('organizations').where({ id: orgId }).update({ lifecycle_status: status, updated_at: now() });
  await audit({ orgId, actorType: 'system', action: 'lifecycle.changed', targetType: 'organization', targetId: orgId, meta: { from: org.lifecycle_status, to: status, ...meta } }, trx);
}

async function uniqueSlug(name, trx) {
  const base = slugify(name);
  let slug = base;
  for (let i = 0; await trx('organizations').where({ slug }).first(); i++) slug = `${base}-${randomString(4).toLowerCase()}`;
  return slug;
}

export function newWidgetKey() { return `wk_${randomString(24)}`; }

/**
 * Creates a fully isolated workspace: organisation, owner membership, default business,
 * and a subscription on the configured free plan.
 */
export async function createOrganization(user, details = {}, { parentOrgId = null, ownerRole = 'owner', isInternal = false } = {}) {
  return db.transaction(async (trx) => {
    const orgId = uuid();
    const verified = !!user.email_verified_at;
    await trx('organizations').insert({
      id: orgId, slug: await uniqueSlug(details.name || user.name, trx), name: details.name || `${user.name}'s workspace`,
      owner_user_id: user.id, country: details.country || null, industry: details.industry || null, company_size: details.company_size || null,
      timezone: details.timezone || 'UTC', language: details.language || 'en', parent_org_id: parentOrgId, is_internal: isInternal,
      lifecycle_status: parentOrgId ? 'onboarding' : verified ? 'onboarding' : 'email_verification_pending',
      onboarding: toJson({ step: 2, completed: ['registration'] }), branding: toJson({}), settings: toJson({}),
      default_currency: details.country === 'LK' ? 'LKR' : 'USD', created_at: now(),
    });
    await trx('memberships').insert({ id: uuid(), org_id: orgId, user_id: user.id, role: ownerRole, created_at: now() });
    await trx('businesses').insert({ id: uuid(), org_id: orgId, name: details.name || 'My business', category: details.industry || null, created_at: now() });
    if (!parentOrgId) {
      const freeCode = await getSetting('default_free_plan', trx);
      const free = await trx('plans').where({ code: freeCode }).first();
      if (free) {
        await trx('subscriptions').insert({ id: uuid(), org_id: orgId, plan_id: free.id, status: 'active', currency: 'USD', interval: 'month', unit_amount: 0,
          current_period_start: now(), current_period_end: null, is_current: true, created_at: now() });
      }
    }
    await audit({ orgId, actorId: user.id, action: 'organization.created', targetType: 'organization', targetId: orgId }, trx);
    return trx('organizations').where({ id: orgId }).first();
  }).then(async (org) => {
    if (!parentOrgId) {
      await notifyOrgAdmins(org.id, 'welcome', { title: `Welcome to ${await getSetting('platform_name')}`, body: 'Your workspace is ready. Add your website and install the chat widget to start talking to your visitors.', action_url: '/app#/onboarding', action_label: 'Continue setup' }, `welcome:${org.id}`);
    }
    return org;
  });
}

export async function updateOrganization(orgId, patch, actorId) {
  const allowed = ['name', 'country', 'industry', 'company_size', 'timezone', 'language', 'default_currency'];
  const upd = Object.fromEntries(Object.entries(patch).filter(([k, v]) => allowed.includes(k) && v !== undefined));
  if (patch.billing_details) upd.billing_details = toJson(patch.billing_details);
  if (patch.onboarding) upd.onboarding = toJson(patch.onboarding);
  if (Object.keys(upd).length) await db('organizations').where({ id: orgId }).update({ ...upd, updated_at: now() });
  await audit({ orgId, actorId, action: 'organization.updated', meta: Object.keys(upd) });
  return db('organizations').where({ id: orgId }).first();
}

export async function advanceOnboarding(orgId, stepName, nextStep) {
  const org = await db('organizations').where({ id: orgId }).first();
  const ob = fromJson(org.onboarding, { step: 2, completed: [] });
  if (!ob.completed.includes(stepName)) ob.completed.push(stepName);
  ob.step = Math.max(ob.step || 1, nextStep);
  await db('organizations').where({ id: orgId }).update({ onboarding: toJson(ob) });
  return ob;
}

/**
 * All workspaces the user can open: direct memberships, plus client workspaces of
 * agencies where the user is an owner/admin.
 */
export async function listUserOrgs(userId) {
  const direct = await db('memberships as m').join('organizations as o', 'o.id', 'm.org_id')
    .where({ 'm.user_id': userId, 'm.status': 'active' }).whereNull('o.deleted_at')
    .select('o.id', 'o.name', 'o.slug', 'o.lifecycle_status', 'o.is_agency', 'o.parent_org_id', 'm.role');
  const agencyIds = direct.filter((o) => o.is_agency && ['owner', 'admin'].includes(o.role)).map((o) => o.id);
  const clients = agencyIds.length ? await db('organizations').whereIn('parent_org_id', agencyIds).whereNull('deleted_at')
    .select('id', 'name', 'slug', 'lifecycle_status', 'is_agency', 'parent_org_id') : [];
  const seen = new Set(direct.map((o) => o.id));
  return [...direct, ...clients.filter((c) => !seen.has(c.id)).map((c) => ({ ...c, role: 'admin', via_agency: true }))]
    .map((o) => ({ ...o, is_agency: !!o.is_agency }));
}

/**
 * Resolve a user's role in an org. Agency owners/admins act as admins on client workspaces.
 * Returns null if the user has no access — this is the core of tenant isolation.
 */
export async function resolveMembership(userId, orgId) {
  const org = await db('organizations').where({ id: orgId }).whereNull('deleted_at').first();
  if (!org) return null;
  const m = await db('memberships').where({ org_id: orgId, user_id: userId, status: 'active' }).first();
  if (m) return { org, membership: m, role: m.role };
  if (org.parent_org_id) {
    const pm = await db('memberships').where({ org_id: org.parent_org_id, user_id: userId, status: 'active' }).whereIn('role', ['owner', 'admin']).first();
    if (pm) return { org, membership: { ...pm, org_id: orgId, via_agency: true }, role: 'admin' };
  }
  return null;
}

// ------------------------------------------------------------------ team

export async function seatCount(orgId) {
  const members = await db('memberships').where({ org_id: orgId, status: 'active' }).count({ c: '*' }).first();
  const pending = await db('invitations').where({ org_id: orgId }).whereNull('accepted_at').whereNull('revoked_at').where('expires_at', '>', now()).count({ c: '*' }).first();
  return Number(members.c) + Number(pending.c);
}

export async function inviteMember(orgId, { email, role, department_id }, inviter) {
  if (!ROLES.includes(role) || role === 'owner') throw badRequest('Invalid role');
  if (!inviter.email_verified_at) throw forbidden('Verify your email address before inviting team members.');
  email = email.trim().toLowerCase();
  const existingUser = await db('users').where({ email }).first();
  if (existingUser && await db('memberships').where({ org_id: orgId, user_id: existingUser.id }).first()) throw conflict('This person is already a member.');
  if (await db('invitations').where({ org_id: orgId, email }).whereNull('accepted_at').whereNull('revoked_at').where('expires_at', '>', now()).first()) throw conflict('An invitation is already pending for this email.');
  await assertCanAdd(orgId, 'max_agents', await seatCount(orgId));
  const token = randomString(40);
  const id = uuid();
  await db('invitations').insert({ id, org_id: orgId, email, role, department_id: department_id || null, token_hash: sha256(token), invited_by: inviter.id, expires_at: addDays(clock.now(), 7).toISOString(), created_at: now() });
  const org = await db('organizations').where({ id: orgId }).first();
  await sendMail({ to: email, subject: `${inviter.name} invited you to ${org.name}`,
    text: `${inviter.name} invited you to join ${org.name} on ${await getSetting('platform_name')} as ${role}.\n\nAccept: ${config.appUrl}/accept-invite?token=${token}\n\nThis invitation expires in 7 days.` });
  await audit({ orgId, actorId: inviter.id, action: 'invitation.created', targetType: 'invitation', targetId: id, meta: { email, role } });
  return { id, token };
}

export async function invitationInfo(token) {
  const inv = await db('invitations').where({ token_hash: sha256(token || '') }).first();
  if (!inv || inv.accepted_at || inv.revoked_at || inv.expires_at < now()) throw notFound('This invitation is invalid or has expired.');
  const org = await db('organizations').where({ id: inv.org_id }).first();
  return { email: inv.email, role: inv.role, org_name: org.name, inv };
}

export async function acceptInvitation(token, user) {
  const { inv } = await invitationInfo(token);
  if (inv.email !== user.email.toLowerCase()) throw forbidden('This invitation was sent to a different email address.');
  await db.transaction(async (trx) => {
    await trx('invitations').where({ id: inv.id }).update({ accepted_at: now() });
    if (!await trx('memberships').where({ org_id: inv.org_id, user_id: user.id }).first()) {
      await trx('memberships').insert({ id: uuid(), org_id: inv.org_id, user_id: user.id, role: inv.role, department_id: inv.department_id, created_at: now() });
    }
    await audit({ orgId: inv.org_id, actorId: user.id, action: 'invitation.accepted', targetType: 'invitation', targetId: inv.id }, trx);
  });
  return db('organizations').where({ id: inv.org_id }).first();
}

// ------------------------------------------------------------------ agency

export async function createClientWorkspace(agencyOrgId, { name, client_limits }, actor) {
  const ent = await getEntitlements(agencyOrgId);
  const agency = ent.org;
  if (!agency.is_agency || !ent.features.has('agency')) throw forbidden('Agency features are not enabled for this workspace.');
  const reseller = fromJson(agency.reseller_settings, {});
  if (reseller.enabled === false) throw forbidden('Reseller access has been disabled by the platform.');
  const count = Number((await db('organizations').where({ parent_org_id: agencyOrgId }).whereNull('deleted_at').count({ c: '*' }).first()).c);
  const max = reseller.max_clients ?? ent.limits.max_client_workspaces;
  await assertCanAdd(agencyOrgId, 'max_client_workspaces', count, 1, { ...ent, limits: { ...ent.limits, max_client_workspaces: max } });
  const client = await createOrganization(actor, { name }, { parentOrgId: agencyOrgId });
  // The agency actor reaches the client via the agency relationship, not a direct membership.
  await db('memberships').where({ org_id: client.id, user_id: actor.id }).delete();
  await db('organizations').where({ id: client.id }).update({ client_limits: toJson(client_limits || {}), owner_user_id: agency.owner_user_id });
  await audit({ orgId: agencyOrgId, actorId: actor.id, action: 'agency.client_created', targetType: 'organization', targetId: client.id });
  return db('organizations').where({ id: client.id }).first();
}

/** Assign an agency team member to an individual client workspace. */
export async function assignAgentToClient(agencyOrgId, clientOrgId, userId, role = 'agent') {
  const client = await db('organizations').where({ id: clientOrgId, parent_org_id: agencyOrgId }).first();
  if (!client) throw notFound('Client workspace not found');
  if (!await db('memberships').where({ org_id: agencyOrgId, user_id: userId }).first()) throw badRequest('User is not a member of the agency');
  if (await db('memberships').where({ org_id: clientOrgId, user_id: userId }).first()) return;
  await assertCanAdd(clientOrgId, 'max_agents', await seatCount(clientOrgId));
  await db('memberships').insert({ id: uuid(), org_id: clientOrgId, user_id: userId, role, created_at: now() });
}
