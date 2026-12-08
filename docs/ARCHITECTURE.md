# Architecture

## Overview

```
                ┌──────────── one Node.js process (stateless, horizontally scalable) ────────────┐
 Browser  ───►  │ Express: marketing pages · /app SPA · /admin SPA · /api/* · /widget/v1/* REST   │
 Widget   ───►  │ Socket.IO: /widget namespace (visitors) · /agent namespace (team members)        │
 Providers ──►  │ /api/webhooks/{payhere,stripe,sandbox} (signature-verified, idempotent)          │
                └───────────────┬──────────────────────────────┬──────────────────────────────────┘
                                │                              │
                      SQLite (dev) / PostgreSQL          Redis (optional): Socket.IO adapter,
                      via Knex — one schema              shared rate-limit counters
                                │
                      Worker process: trials, renewals, dunning, retention, deletions
```

The code is in `src/` and has no build step:

- `http/routes/` holds thin controllers.
- `services/` holds the domain logic (entitlements, billing, chat, lifecycle, metrics, affiliates).
- `realtime/` is the Socket.IO server.
- `web/` holds the server-rendered marketing site.
- `public/` holds the dashboard and admin SPAs (plain JS) and the widget.

## Multi-tenancy

Tenants are separated by row, with every tenant row carrying `org_id`:

```
Platform → Organisation (tenant) → Businesses → Websites (widget_key) → Visitors/Conversations/Messages
                     └→ Memberships (users × orgs, role) → Departments
Agency organisation → client Organisations (parent_org_id)
```

Isolation is enforced in several layers:

1. **`requireOrg` middleware.** Every `/api/orgs/:orgId/*` route resolves the caller's membership. If the user is not a member (or an owner/admin of the parent agency), the response is **404**, so other tenants' existence is never revealed.
2. **Scoped queries.** Every handler filters by `req.org.id`.
3. **`owned()` guard.** Any ID supplied by a client (business, department, website…) is re-checked against the caller's org, so a foreign ID gives a 400.
4. **Widget routing.** The public widget key resolves to exactly one website and organisation. A visitor token is bound to its website, and messages from a token issued for another website are refused.
5. **Realtime rooms.** Sockets join `org:<id>`, `visitor:<id>` and `user:<id>` rooms only after authentication. Domain events are emitted only to the owning org's rooms.
6. **Public API keys.** Keys are hashed and belong to one org.

Tests in `test/tenancy.test.js` and `test/realtime.test.js` assert each of these.

Users can belong to many organisations and switch between them in the dashboard. Roles, from highest rank to lowest, are:

1. owner
2. admin
3. manager
4. agent

Agents with a department see only their department's chats and chats assigned to them.

**Agencies.** An agency organisation (`is_agency` plus the `agency` feature) creates client workspaces. Owners and admins of the agency get admin access to every client. Other agency staff must be assigned to individual clients. A client without its own subscription inherits the agency plan, capped by `client_limits`. Client workspaces never see each other or the agency.

## Entitlement engine

Controllers never contain plan logic. They ask `services/entitlements.js`:

- `getEntitlements(orgId)` merges these sources into `{ plan, features, limits, restricted }`:
  - plan limits and features (stored as data in the `plans` table)
  - subscription `custom_limits` and `custom_features` (enterprise contracts, internal overrides)
  - add-ons
  - per-agent quantity
  - agency `client_limits`
  - account status
- `assertFeature` returns 402 `feature_unavailable`.
- `assertCanAdd` (count limits such as websites, agents and campaigns) returns 402 `limit_reached`.
- `consume(metric)` meters monthly usage (conversations, API calls, AI, automation runs) in `usage_counters`.
- Each 402 carries `upgrade_url`, which the dashboard turns into an upgrade prompt.
- `maybeWarn` sends one notification per threshold per period, at 75/90/100% (configurable).

Plans, prices (USD and LKR, monthly/annual/lifetime), limits and features are all edited in **/admin → Plans & features**. The six default packages (Free, Essential, Professional, Business, Enterprise, Internal) are only seed data (`services/catalog.js`).

## Billing

All money is stored in integer minor units with an ISO currency code. Revenue analytics convert to USD with the configurable `fx_to_usd` setting.

| Flow | Implementation |
|---|---|
| New / upgrade | `quote` computes the price, coupon and **proration credit** for unused time. `checkout` creates an invoice whose `action` describes what to apply, then redirects to the provider. |
| Payment | The provider webhook calls `settleInvoice`, in **one DB transaction**, with three idempotency guards: a unique `(provider, event_id)` on `payment_events`, a unique `(provider, provider_payment_id)` on `payments`, and the invoice must still be `open` with a matching amount and currency. |
| Downgrade | Scheduled for the end of the period (or immediate from a trial or free plan). Data is **never deleted**: new items above the limit are blocked instead. |
| Renewal / dunning | The worker issues renewal invoices. An unpaid invoice moves the account to past_due, then a grace period (default 7 days), then suspended (chat and replies restricted), then expired. Reminders are sent at each step. |
| Trials | One per organisation. Reminders 3 days and 1 day before the end, then the account reverts to Free. |
| Cancellation | At the end of the period by default. It can be resumed before then. |
| Enterprise | Super admins assign plans with custom limits, a negotiated amount, a contract reference and a custom period, and can issue manual invoices or mark bank transfers as paid. |
| Internal | Only `super_admin` can assign it. It sets `organizations.is_internal`. It is never invoiced or renewed, and is excluded from every revenue metric. |
| Providers | `services/payments/`: PayHere (LKR), Stripe (international), and a sandbox for dev and tests. Adding a provider means implementing `createCheckout`, `parseWebhook` and `refund`. |

## Lifecycle

`organizations.lifecycle_status` moves through these states:

- registered
- email_verification_pending
- onboarding
- trial_active / subscription_active
- payment_overdue
- grace_period
- suspended
- cancelled / expired
- scheduled_for_deletion
- deleted

Owners can export all workspace data (JSON) at any time. Deletion is scheduled with a retention window (`deletion_retention_days`) and can be cancelled. The data is then purged by the worker.

## SaaS metrics

`services/metrics.js` computes the following:

- MRR and ARR
- revenue (net of refunds) and outstanding invoices
- new, cancelled and expired subscriptions
- free→paid and trial→paid conversion
- customer and revenue churn
- ARPA and LTV
- failed payments
- revenue by plan, country and provider
- expenses and gross margin
- time series by day, week, month and year

Every query excludes `is_internal` and `is_demo` organisations. MRR movements are recorded in `subscription_events` (`mrr_before_usd` / `mrr_after_usd`), so historical charts don't depend on the current state.

## Realtime

- **`/widget` namespace.** Authenticated by widget key plus visitor token. Visitors beyond the plan's `max_concurrent_visitors` can still chat but are not live-tracked.
- **`/agent` namespace.** Authenticated by session cookie or token plus `org_id` membership. Capped by `max_socket_connections`.
- **Fallback.** The widget falls back to REST (`/widget/v1/:key/*`) when WebSockets are unavailable.
- **Event bus.** Domain events go through an in-process bus (`lib/bus.js`) to the socket rooms, outgoing webhooks (HMAC-signed, auto-disabled after repeated failures) and automations.

## Scaling

The web tier is stateless apart from the in-memory presence maps, so it scales out like this:

1. Run N web instances behind a load balancer with sticky sessions. Socket.IO's HTTP long-polling transport needs stickiness; pure WebSocket clients don't.
2. Set `REDIS_URL`. Socket.IO then broadcasts across instances through the Redis adapter, and rate-limit counters become shared.
3. Use PostgreSQL (`DB_CLIENT=pg`). The Knex pool is 2–20 per instance. Add read replicas for analytics if needed.
4. Run the worker separately (`RUN_JOBS_IN_WEB=false` on web nodes) and run exactly one worker. Jobs are idempotent, so an accidental double run is harmless.
5. Static assets (`/widget.js`, SPAs) can be served from a CDN.

Current single-node limits:

- Presence (online visitor and agent lists) is per instance. With several instances, the dashboard's live-visitor list shows only visitors connected to that instance. The next step is to move presence into Redis hashes.
- SQLite allows one writer at a time. It is for development and very small deployments only.

Resource protection:

- per-IP widget REST limits;
- per-visitor and per-org message rates;
- spam and duplicate-message heuristics;
- per-user dashboard API limits;
- per-key API limits (`api_rate_per_minute`);
- monthly quotas;
- concurrent visitor and socket caps;
- body size limits.

## Security

| Area | Measures |
|---|---|
| Passwords and sessions | bcrypt password hashes. JWT sessions in an httpOnly, SameSite=Lax cookie (Secure in production). A Bearer header is also accepted for API clients. |
| Stored secrets | Verification, reset, visitor and API tokens are stored only as SHA-256 hashes. |
| Response headers | Helmet sets the headers, including a CSP that forbids inline event handlers (`script-src-attr 'none'`). |
| Input | All input is validated with zod. All dynamic HTML in the SPAs is escaped with `UI.esc`. |
| Webhooks | Signatures are verified: PayHere md5, Stripe `t.v1` HMAC with a timestamp, sandbox HMAC. Outgoing webhooks are HMAC-signed. |
| Audit log | Records security-relevant and billing actions, for both tenant actions and platform staff actions. |
| Platform staff | Roles are `super_admin`, `admin`, `finance` and `support`. Internal plans, internal status and system settings need `super_admin`. |
