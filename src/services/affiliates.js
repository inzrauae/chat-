import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid, randomString } from '../lib/crypto.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { getSetting } from '../lib/settings.js';
import { addDays, clock } from '../lib/clock.js';

/** Affiliate programme. All commission rules come from platform settings or per-affiliate overrides. */
export async function applyAffiliate(user, { website, application, payout_details }) {
  if (!(await getSetting('affiliate')).enabled) throw badRequest('The affiliate programme is currently closed.');
  if (await db('affiliates').where({ user_id: user.id }).first()) throw conflict('You have already applied.');
  const code = `${user.name.split(' ')[0].toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10) || 'partner'}${randomString(5).toLowerCase()}`;
  const a = { id: uuid(), user_id: user.id, code, status: 'pending', website: website || null, application: toJson(application || null), payout_details: toJson(payout_details || null), created_at: now() };
  await db('affiliates').insert(a);
  return a;
}

/** Link or coupon attribution at signup, with basic fraud checks. */
export async function attributeReferral({ orgId, userEmail, referralCode, couponCode, ip }) {
  let affiliate = null; let source = 'link';
  if (referralCode) affiliate = await db('affiliates').where({ code: referralCode, status: 'approved' }).first();
  if (!affiliate && couponCode) {
    const c = await db('coupons').whereRaw('lower(code) = ?', [String(couponCode).toLowerCase()]).whereNotNull('affiliate_id').first();
    if (c) { affiliate = await db('affiliates').where({ id: c.affiliate_id, status: 'approved' }).first(); source = 'coupon'; }
  }
  if (!affiliate) return null;
  const owner = await db('users').where({ id: affiliate.user_id }).first();
  let flag = null;
  if (owner.email.toLowerCase() === userEmail.toLowerCase()) flag = 'self_referral';
  else if (ip) {
    const sameIp = await db('referrals').where({ affiliate_id: affiliate.id, ip }).where('created_at', '>', addDays(clock.now(), -1).toISOString()).count({ c: '*' }).first();
    if (Number(sameIp.c) >= 3) flag = 'repeated_ip';
  }
  const r = { id: uuid(), affiliate_id: affiliate.id, org_id: orgId, source, ip: ip || null, flagged: !!flag, flag_reason: flag, created_at: now() };
  await db('referrals').insert(r);
  return r;
}

/** Called inside the payment settlement transaction. One commission per payment (unique). */
export async function recordCommission(trx, { orgId, paymentId, amountUsd }) {
  const ref = await trx('referrals').where({ org_id: orgId }).first();
  if (!ref || ref.flagged) return;
  const aff = await trx('affiliates').where({ id: ref.affiliate_id, status: 'approved' }).first();
  if (!aff) return;
  const cfg = await getSetting('affiliate', trx);
  const recurring = aff.recurring ?? cfg.recurring;
  const months = aff.recurring_months ?? cfg.recurring_months;
  const prior = Number((await trx('commissions').where({ referral_id: ref.id }).count({ c: '*' }).first()).c);
  if (prior > 0 && !recurring) return;
  if (recurring && months && prior >= months) return;
  const pct = aff.commission_percent ?? cfg.default_percent;
  const amount = Math.round(amountUsd * pct / 100);
  if (amount <= 0) return;
  await trx('commissions').insert({ id: uuid(), affiliate_id: aff.id, referral_id: ref.id, payment_id: paymentId, amount_usd: amount, status: 'pending', created_at: now() });
}

export async function reverseCommission(trx, paymentId) {
  await trx('commissions').where({ payment_id: paymentId }).whereIn('status', ['pending', 'approved']).update({ status: 'reversed', updated_at: now() });
}

export async function affiliateDashboard(userId) {
  const a = await db('affiliates').where({ user_id: userId }).first();
  if (!a) return null;
  const cfg = await getSetting('affiliate');
  const commissions = await db('commissions').where({ affiliate_id: a.id }).orderBy('created_at', 'desc');
  const sum = (s) => commissions.filter((c) => s.includes(c.status)).reduce((t, c) => t + c.amount_usd, 0);
  const requested = (await db('payouts').where({ affiliate_id: a.id, status: 'requested' })).reduce((t, p) => t + p.amount_usd, 0);
  return {
    affiliate: { ...a, application: fromJson(a.application), payout_details: fromJson(a.payout_details) },
    referral_link: `/r/${a.code}`,
    referrals: Number((await db('referrals').where({ affiliate_id: a.id }).count({ c: '*' }).first()).c),
    paying_referrals: Number((await db('commissions').where({ affiliate_id: a.id }).countDistinct({ c: 'referral_id' }).first()).c),
    pending_usd: sum(['pending']), available_usd: sum(['approved']) - requested, paid_usd: sum(['paid']),
    min_payout_usd: cfg.min_payout_usd, commissions: commissions.slice(0, 50),
    payouts: await db('payouts').where({ affiliate_id: a.id }).orderBy('created_at', 'desc'),
  };
}

export async function requestPayout(userId) {
  const d = await affiliateDashboard(userId);
  if (!d || d.affiliate.status !== 'approved') throw notFound('Affiliate account not active');
  if (d.available_usd < d.min_payout_usd) throw badRequest(`Minimum payout is USD ${(d.min_payout_usd / 100).toFixed(2)}.`);
  const p = { id: uuid(), affiliate_id: d.affiliate.id, amount_usd: d.available_usd, status: 'requested', created_at: now() };
  await db('payouts').insert(p);
  return p;
}

export async function markPayoutPaid(payoutId, reference) {
  const p = await db('payouts').where({ id: payoutId }).first();
  if (!p || p.status !== 'requested') throw badRequest('Payout not payable');
  await db.transaction(async (trx) => {
    await trx('payouts').where({ id: p.id }).update({ status: 'paid', reference, paid_at: now() });
    let remaining = p.amount_usd;
    for (const c of await trx('commissions').where({ affiliate_id: p.affiliate_id, status: 'approved' }).orderBy('created_at')) {
      if (remaining < c.amount_usd) break;
      remaining -= c.amount_usd;
      await trx('commissions').where({ id: c.id }).update({ status: 'paid', payout_id: p.id });
    }
  });
}
