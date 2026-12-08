# Applantics LiveChat

A commercial, multi-tenant live chat SaaS platform. One Node.js codebase serves four applications:

| Application | URL | Who uses it |
|---|---|---|
| Public marketing site | `/` (pricing, demo, blog, help, docs, status, signup…) | Prospects |
| Customer SaaS dashboard | `/app` | Subscribers and their teams |
| Platform Super Admin | `/admin` | Platform staff (`super_admin`, `admin`, `finance`, `support`) |
| Embeddable chat widget | `/widget.js` | Visitors on subscribers' websites |

## Quick start (development)

Needs Node.js 22 or newer. No database server, Redis or paid service is needed for development: it uses SQLite, prints emails to the console and pays through a sandbox provider.

```bash
npm install
cp .env.example .env          # then set PLATFORM_ADMIN_EMAIL / PLATFORM_ADMIN_PASSWORD
npm run setup                 # migrate + seed plans, add-ons, CMS content, demo workspace, super admin
npm run dev                   # http://localhost:3000
```

- Sign up at `/signup`. The verification link is printed in the server console.
- Sign in with the `PLATFORM_ADMIN_*` credentials and open `/admin`.
- `/demo` runs the real widget against a demonstration workspace. That workspace is flagged `is_demo`, so it is excluded from revenue.
- Paid checkouts open the sandbox checkout page (`/billing/sandbox-checkout`). It settles invoices through the same idempotent path real providers use.

### Your own businesses (internal subscription)

Nothing about the operator's businesses, domains or team is hardcoded. Register an owner account, then either:

- assign the **Internal** plan in `/admin`: Organisations → open the workspace → Assign plan. Only super admins can do this. Or:
- run `node scripts/create-internal-org.js --owner you@company.com --name "Group" --businesses "Brand A,Brand B,Brand C"`.

Internal workspaces never get invoices or renewals, and never count toward MRR, revenue, churn or conversion.

## Scripts

| Command | What it does |
|---|---|
| `npm start` | Web + realtime server. Lifecycle jobs run in-process unless `RUN_JOBS_IN_WEB=false`. |
| `npm run worker` | Background job runner for trials, renewals, dunning, retention and deletions (`--once` for cron). |
| `npm run setup` | Migrate and seed. Safe to run repeatedly. |
| `npm test` | Automated test suite: in-memory DB, no network. |
| `npm run loadtest -- --url … --key wk_…` | Visitor load test. See [docs/LOAD_TESTING.md](docs/LOAD_TESTING.md). |

## Configuration

Everything is in `.env` (see `.env.example`). Main switches:

| Area | Variables |
|---|---|
| Database | `DB_CLIENT=sqlite` (default, file `SQLITE_FILE`) or `DB_CLIENT=pg` + `DATABASE_URL` |
| Horizontal scaling | `REDIS_URL` enables the Socket.IO Redis adapter and shared rate limits. Requires `npm i @socket.io/redis-adapter redis`. |
| Email | `MAIL_DRIVER=console` or `smtp` + `SMTP_URL` |
| Payments | `PAYHERE_MERCHANT_ID/SECRET` (Sri Lanka, LKR), `STRIPE_SECRET_KEY/WEBHOOK_SECRET` (international). The sandbox is disabled automatically in production. |
| Google sign-in | `GOOGLE_CLIENT_ID/SECRET` |
| AI chatbot | `AI_PROVIDER=none` answers from the knowledge base by keyword. `AI_PROVIDER=anthropic` + `ANTHROPIC_API_KEY` uses Claude (`AI_MODEL`, default `claude-opus-5-5`). |

**Telegram:** each workspace connects its own bot in Dashboard → Integrations → Telegram. Visitor messages, AI answers and dashboard replies are forwarded to the linked Telegram group as cards with buttons (Take, Assign, Reply, Resolve, Pending, Note, History). Pressing Reply, Note or Take on a card makes that member's typed messages go to that customer for the next 30 minutes, even if they don't use Telegram's reply box. Without a picked chat, typing answers the chat you are assigned to, otherwise the most recent visitor, and the bot says who got it when several chats are open. Using Reply on a message answers that specific visitor. Messages starting with `//` stay internal, and `/close` closes the chat. Every chat has a fixed number (#12). Group members can `/take 12` or `/assign 12 @username`. An assigned member's typed messages go to their chat, they are @mentioned on new messages from that visitor, and others can't answer that chat by accident (unless they use Reply). `/chats` lists open chats. When `APP_URL` is `https://…`, the bot webhook is registered automatically. Otherwise (local development) the server polls Telegram every 2 seconds. Run only one polling process.

**Email (SMTP):** each workspace can connect its own mailbox, for example a cPanel account, in Dashboard → Integrations → Email (SMTP). The login is checked before it is saved. The password is encrypted (`SECRETS_KEY`) and never shown again. It is used for:

- emailing agent replies to visitors who have left the website (quick replies are batched; internal notes are never sent);
- an optional chat transcript when a chat is resolved;
- team alerts for new offline messages.

Account and billing emails still use the platform `MAIL_*` settings. In production, only public mail servers on ports 25, 465, 587 and 2525 are allowed.

Payment webhook URLs to register with providers:

- `POST /api/webhooks/payhere`
- `POST /api/webhooks/stripe`

Business rules are edited at runtime in **/admin → Configuration**, not in code. They include grace period, suspension days, warning thresholds, currencies, exchange rates, retention and affiliate commission. Plans, limits, features and prices are edited in **/admin → Plans & features**.

## Tests

`npm test` covers the required scenarios end to end over HTTP and WebSockets:

1. Two subscribers get isolated workspaces: `test/tenancy.test.js`
2. Cross-tenant access is refused (404) and foreign IDs are rejected: `test/tenancy.test.js`
3. Plan limits are enforced, with an upgrade URL: `test/billing.test.js`
4. Duplicate and forged payment webhooks are idempotent or rejected: `test/billing.test.js`
5. A widget key routes chats to the right organisation and website: `test/tenancy.test.js`
6. One team serves several websites: `test/tenancy.test.js`
7. Upgrades unlock features immediately, with proration credit: `test/billing.test.js`
8. Downgrades keep data and block new items above the limit: `test/billing.test.js`
9. Internal subscriptions produce no revenue and need a super admin: `test/billing.test.js`
10. Agency client workspaces are isolated from each other: `test/tenancy.test.js`

The suite also covers:

- realtime tenant isolation: `test/realtime.test.js`
- trials, dunning and suspension: `test/billing.test.js`
- smoke tests of every marketing page and dashboard/admin endpoint: `test/smoke.test.js`

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) covers tenancy, entitlements, billing, realtime, scaling and security.
- [docs/LOAD_TESTING.md](docs/LOAD_TESTING.md) covers the load-test procedure and measured results.

## Production

`docker compose up --build` starts the app, a worker, PostgreSQL and Redis (see `docker-compose.yml`). For production:

- set `NODE_ENV=production`, a strong `JWT_SECRET`, `APP_URL` and real payment and SMTP credentials;
- run the server behind a TLS-terminating proxy that supports WebSockets.

## Browser Web Push

Browser push notifications use Web Push/VAPID and a root service worker. They require HTTPS (localhost is allowed for development).

1. Generate keys:
   ```sh
   npx web-push generate-vapid-keys
   ```
2. Set `WEB_PUSH_PUBLIC_KEY`, `WEB_PUSH_PRIVATE_KEY`, and `WEB_PUSH_SUBJECT` in `.env`. Keep the private key secret.
3. Run `npm run migrate`.
4. Deploy and keep `/push-sw.js` at the dashboard origin root.
5. Open Dashboard → Settings, click **Enable notifications**, grant browser permission, and optionally send a test notification.

Each authenticated agent may subscribe multiple devices. The dashboard stores subscriptions, preferences and delivery logs in MySQL/PostgreSQL/SQLite. Expired push subscriptions (HTTP 404/410) are removed automatically. Visitor messages notify the assigned agent or available agents in the conversation department when unassigned. Telegram delivery is independent and remains active.

### cPanel deployment

- Host the Node.js app in cPanel's Application Manager or run the existing Passenger/Node process under HTTPS.
- Set `NODE_ENV=production`, `APP_URL=https://your-domain.example`, `JWT_SECRET`, database variables, and both VAPID keys.
- Build/deploy dependencies with `npm install --omit=dev`, then run `npm run migrate`.
- Start/restart the application through cPanel. Web Push delivery is direct HTTP from the Node process; no Redis or permanent separate worker is required.
- Configure an SSL certificate and force HTTPS. The root service worker will not register over insecure public HTTP.
- On shared hosting, leave the existing Node process running via cPanel Application Manager. Cron is optional: direct delivery happens when a customer message arrives.
