export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message || code);
    this.status = status; this.code = code; this.details = details;
  }
}
export const badRequest = (msg, details) => new AppError(400, 'bad_request', msg, details);
export const unauthorized = (msg = 'Authentication required') => new AppError(401, 'unauthorized', msg);
export const forbidden = (msg = 'You do not have access to this resource') => new AppError(403, 'forbidden', msg);
export const notFound = (msg = 'Not found') => new AppError(404, 'not_found', msg);
export const conflict = (msg) => new AppError(409, 'conflict', msg);
export const tooMany = (msg = 'Rate limit exceeded', details) => new AppError(429, 'rate_limited', msg, details);
/** 402 Payment Required: subscription entitlement problems. Always carries an upgrade hint. */
export const limitReached = (limitKey, limit, current) =>
  new AppError(402, 'limit_reached', `Your plan allows ${limit} for "${limitKey}". Upgrade to increase this limit.`, { limit_key: limitKey, limit, current, upgrade_url: '/app#/billing' });
export const featureUnavailable = (feature) =>
  new AppError(402, 'feature_unavailable', `"${feature}" is not included in your current plan.`, { feature, upgrade_url: '/app#/billing' });
export const accountRestricted = (status) =>
  new AppError(402, 'account_restricted', `This workspace is ${status}. Please update billing to continue.`, { status, upgrade_url: '/app#/billing' });
