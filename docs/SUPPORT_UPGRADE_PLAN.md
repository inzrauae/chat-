# Support platform upgrade: audit and plan

This document tracks the upgrade to a centralized multi-website support desk with Telegram as a first-class agent channel.

## 1. Audit of the existing system (2026-12-08)

### Stack

The brief assumes Laravel and MySQL, but the existing application is **Node.js 22**:

- Express 4 for the HTTP layer;
- Socket.IO 4 for real-time updates;
- Knex for database access (SQLite in development, PostgreSQL in production);
- plain-JavaScript SPAs for the dashboard and admin, plus an embeddable widget.

Following the brief's own rules ("do not rebuild", "use the existing stack"), the upgrade stays on Node.js. Each Laravel item maps to an existing equivalent:

| Brief asks for | Existing equivalent |
|---|---|
| Laravel | Express services and routes (`src/services`, `src/http`) |
| Laravel Queue | Background worker (`src/worker.js`) plus in-process async delivery; Redis is optional |
| Laravel Reverb / WebSockets | Socket.IO (already live), with automatic REST fallback in the widget |
| MySQL | Knex. **Gap:** a MySQL driver needs adding and testing, for cPanel hosting. |

### Already working (kept as-is)

| Area | What exists |
|---|---|
| Multi-website | Workspace → businesses → websites. Each website has its own widget key, enable/disable, widget colours and texts, and allowed domains. Every conversation stores `website_id`, and the inbox API filters by website. Add, edit and delete are in the dashboard. |
| Widget | Shadow-DOM widget with WebSocket plus REST fallback. Secure visitor token (stored hashed) that recognises returning visitors. Offline form, AI assistant, campaigns. |
| Team | Users can belong to several workspaces. Roles: owner, admin, manager, agent. Departments, availability (online/away/offline), max concurrent chats, invitations, audit log. |
| Inbox | Real-time inbox with filters (open, mine, unassigned, pending, closed, all), search, internal notes, tags, assignment, takeover, rating, visitor panel. |
| Routing | Automatic assignment to the least-busy online agent, department scoping for agents, and keyword automation rules (assign department or user, tag, reply, close). |
| Canned responses | Shortcut plus body, per workspace, with `created_by` recorded. |
| Telegram (built this week) | One bot per workspace linked to one group with a secret `/connect` code. Every visitor message is forwarded with website, name, email, page and a stable chat number. Replies (typed, Reply, or numbered) reach the right visitor through the website. `/take`, `/assign @user`, `/release`, `/close`, `/chats`. Assignee @-mention. Protection against answering someone else's chat. Webhook secret verification. Mapping table `telegram_links`. Tested. |
| Security | Hashed tokens and keys, signed webhooks, CSP, zod validation, rate limits, spam guard, role checks, tenant isolation tests, audit log. |

### Gaps against the brief

| # | Area | Gap |
|---|---|---|
| G1 | Telegram | No **inline buttons** or `callback_query` handling. |
| G2 | Telegram | **Any member of the group** can act. There is no check that the Telegram user is an authorised agent. |
| G3 | Telegram | Telegram members are not linked to dashboard agents, so assignments made in Telegram and in the dashboard are separate. |
| G4 | Telegram | No idempotency on `update_id`, so webhook retries could post a reply twice. No retry queue for failed sends. |
| G5 | Telegram | Notifications don't show status, assigned agent (from the dashboard), or conversation ID. Telegram notes and status changes are only partly supported. |
| G6 | Conversations | Statuses are `open/pending/closed`. Missing: **new, assigned, resolved, reopened**. No **priority**. |
| G7 | Conversations | **File attachments** have a column but no upload endpoint or storage. |
| G8 | Conversations | No unread counts per agent. No assignment history (`conversation_assignments`). |
| G9 | Agents | No Telegram user ID field. No Team Leader naming (`manager` exists). No available/busy status separate from online. No per-agent history or activity screens. |
| G10 | Routing | No department routing UI with categories. Round-robin is not offered (least-busy only). |
| G11 | Canned responses | No categories and no personal-vs-global templates. |
| G12 | Visitors | Browser and device are not parsed from the user agent. Country is not filled in. No first-visit field (`created_at` can serve). |
| G13 | SLA | No first-response target, warning or escalation alerts. |
| G14 | Reports | No resolution time, per-website resolution rate, leads per website, or Yesterday/Today presets. No CSV/Excel export. |
| G15 | Dashboard | No dark mode. Inbox is two panels, not three. No emoji picker. No "Telegram bot settings" page (it is under Integrations). |
| G16 | Per-website API keys | API keys exist per workspace only. The widget key is per website. |
| G17 | Hosting | No MySQL driver. cPanel deployment is undocumented: Passenger, cron-based worker, WebSocket limits. |

## 2. Approach

- All five websites live in **one workspace** (an internal subscription). Each one is a "website" with its own widget key, branding and filters. Adding a sixth website is a dashboard action, with no code change.
- **One bot, one support group**, as already built. Telegram becomes a full agent channel:
  - every group member who acts is matched to a dashboard agent through `telegram_user_id`;
  - unknown members are refused;
  - every action is recorded in the same conversation, assignment and activity tables the dashboard uses.
- Increments are small. Each one ships with automated tests, and existing tests must stay green. The widget embed code never changes, so the five websites keep working throughout.

## 3. Increments

| # | Increment | Closes | Main changes |
|---|---|---|---|
| 1 | **Telegram agent channel, reliable** | G1, G2, G3, G4, G5 | `memberships.telegram_user_id`, with linking via `/link CODE` sent to the bot privately. Only linked agents can act. Inline buttons on each notification (Take, Assign, Transfer, Note, Pending, Resolve, History) with callback handling and anti-double-click. `telegram_updates` table for `update_id` idempotency. Outbox with retry and backoff for failed sends. Notification shows website, customer, email, chat #, status, agent, page. Telegram and dashboard assignments are unified (`assigned_user_id`). |
| 2 | **Conversation model** | G6, G8 | Statuses: new, open, assigned, pending, resolved, reopened. Old `closed` maps to resolved. Priority (low, normal, high, urgent). `conversation_assignments` history. Per-agent unread counts. `resolved_at` and resolution time. |
| 3 | **Attachments** | G7 | Secure uploads (type and size allow-list, random names, served via signed URLs). Widget, dashboard and Telegram (photos/documents both ways). Storage quota. |
| 4 | **Agents and routing** | G9, G10 | Telegram ID, busy status, Team Leader label, agent profile page (history, activity, stats). Department routing rules from keywords or the pre-chat question. Optional round-robin. Transfer to a department or agent. |
| 5 | **Canned responses** | G11 | Categories, search, personal vs global, `/` shortcut picker in the reply box and in Telegram (`/r shortcut`). |
| 6 | **Visitor intelligence** | G12 | User-agent parsing (browser, OS, device). Country from proxy headers (Cloudflare/cPanel), no paid GeoIP. First and last visit, previous conversations. Telegram shows only what agents need. |
| 7 | **SLA and alerts** | G13 | Per-workspace rules (first response target, warning, escalation). Worker job that sends deduplicated Telegram and dashboard alerts for unassigned and unanswered conversations. |
| 8 | **Inbox and dashboard UI** | G15, G16 | Three-panel inbox (filters, list, chat plus customer panel), unread badges, priority and status chips, emoji picker, dark/light mode, mobile layout. Overview page with the requested statistics. Telegram Bot Settings page. Per-website API keys. |
| 9 | **Reports** | G14 | Website and agent reports with Today, Yesterday, 7 days, 30 days and custom ranges. CSV and Excel (`.xlsx`) export. |
| 10 | **Hosting and go-live** | G17 | MySQL support (tested). cPanel guide: Node.js App, cron worker, Telegram webhook, WebSocket fallback. Connect the five websites. Load and failure tests: Telegram down, duplicate updates, two agents taking the same chat. |

## 4. Definition of done (from the brief)

1. Five or more websites run on one system, and new websites are added from the dashboard.
2. All customer messages reach one Telegram group.
3. Multiple agents claim, assign, transfer and reply, from Telegram or the dashboard.
4. Every conversation keeps its own history, with no mix-ups between websites or customers. This is covered by automated tests.
5. Website and agent analytics, with export.
6. Reliable delivery: idempotent updates, retries, and no duplicate replies.
