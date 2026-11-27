# ServiceHub — Backend Roadmap (phase by phase)

One backend serves **three apps**: the website (customer + provider dashboards, `serviceHub-frontend`), and the admin app (`serviceHub-dashboard`).
We build **by feature (vertical slices)**, never "admin first" or "frontend first": every phase ships the tables, the endpoints for *every* role that touches that feature, and switches the matching frontend pages from dummy data to the real API.

Legend — roles: **C** customer · **P** provider · **A** admin (super admin / support) · **Pub** public (no login).

---

## 0. Where the backend is today

| Area | State |
|---|---|
| Stack | Express 5, TypeScript, Prisma 7 (Postgres / Neon), zod, JWT + refresh sessions, bcrypt, Cloudinary, multer |
| Modules | `auth`, `b_profile`, `customer`, `orders`, `provider`, `service` (+ `health`) |
| Models | `Account` (role `CUSTOMER`/`PROVIDER`), `BusinessProfile`, `Service`, `Order` (PENDING/CONFIRMED/COMPLETED/CANCELLED), `RefreshSession` |
| Missing | admin roles, categories, verification, payments, reviews, messages, notifications, support/disputes, subscriptions, analytics, settings, audit logs |
| Frontend contract today | `services.api.ts` calls `/service/my-services`, `/service/create-service`, `/service/update-service/:id`, … and `NEXT_PUBLIC_USE_BACKEND_SERVICES` switches the provider "My Services" pages between dummy and real data |

Base URL used by the frontends: `http://localhost:5000/api/v1`.
**Rule:** keep every existing path working; new modules use clean REST paths.

---

## 1. Full feature inventory (everything the three apps need)

| Domain | Customer (C) | Provider (P) | Admin (A) |
|---|---|---|---|
| Auth & account | sign up/in, refresh, logout, forgot/reset password, profile, change password, addresses, settings, notification prefs | same + business profile | admin sign-in, staff accounts, roles & permissions, suspend/activate/delete users |
| Categories | browse | request new category, enable/disable own | CRUD, sub-categories, commission rate, ordering |
| Business | — | profile, logo/cover, documents, service areas, hours, staff members | verification queue (approve/reject/suspend), history, notes |
| Services | search, filter, sort, detail, favorites | CRUD, images, inclusions/exclusions/features, availability toggle | list, moderate (approve/reject/changes/suspend), feature, notes |
| Orders & bookings | book, pay, reschedule, cancel, history, calendar | accept/decline, complete, calendar & availability, order detail | monitor all, bookings calendar, force-cancel, notes |
| Money | pay (card/bKash/Nagad/cash), receipts, refunds | earnings, transactions, payouts, bank/MFS details | payments, refunds, commissions, payout approval, ledger |
| Reviews | write, edit, delete | read, reply, report | moderate, hide, flag keywords |
| Communication | messages, notifications | messages, notifications | broadcast / system notifications |
| Support | tickets, disputes | tickets, disputes | inbox, assign, priority, canned replies, dispute resolution |
| Subscriptions | — | plan, billing, limits | plans CRUD, subscribers, revenue |
| CRM & analytics | — | customer list, CRM segments/notes/follow-ups, analytics | overview, reports, exports |
| Platform | maintenance notice | maintenance notice | settings, audit logs, maintenance mode |

---

## 2. Working agreement (applies to every phase)

1. **Layout per module:** `route → controller → service → validation(zod)`; Prisma only in `service`. Same as the existing modules.
2. **Responses:** always `sendResponse` `{ success, message, data, meta? }`; errors via `AppError` + error middleware.
3. **Lists:** every list endpoint supports `page, limit, search, sort, order` + filters (reuse `utils/pagination`, `queryFilters`, `sorting`). The admin tables rely on this.
4. **Auth:** `auth.middleware` then `authorize(...roles)`. Ownership checks in the service layer (a provider can only touch their own rows).
5. **Money** is stored as integer minor units or `Decimal`; never `Float`.
6. **Soft delete** (`deletedAt`) for users, services, businesses — admin "delete" must be reversible and audited.
7. **Audit:** every admin mutation writes an `AuditLog` row (phase 2 provides the helper).
8. **Each phase ends with:** migration committed · seed data · tests for happy path + permission failures · `npm run typecheck` clean · frontend pages switched · a short entry in this file's "Done" column.
9. **Frontend switch pattern:** keep the dummy data behind a flag per area (like `NEXT_PUBLIC_USE_BACKEND_SERVICES`) so unfinished areas never break.

---

## 3. Phases at a glance

| # | Phase | Main outcome | Depends on |
|---|---|---|---|
| 0 | Foundation | conventions, RBAC, uploads, seed, test setup | — |
| 1 | Auth, accounts & roles | real admin login, user & staff management | 0 |
| 2 | Platform settings & audit logs | settings store, audit trail, maintenance flag | 1 |
| 3 | Categories | taxonomy + commission rates | 1 |
| 4 | Business onboarding & verification | provider profile, documents, staff, verification queue | 1, 3 |
| 5 | Services & moderation | full catalogue, search, moderation | 3, 4 |
| 6 | Orders & bookings | booking flow, provider calendar, admin monitor | 5 |
| 7 | Payments, refunds, commissions, payouts | money flow & ledger | 6, 2 |
| 8 | Reviews | ratings, replies, moderation | 6 |
| 9 | Notifications & messages | in-app + email/SMS, chat | 6 |
| 10 | Support & disputes | tickets, disputes, resolution | 6, 7 |
| 11 | Subscriptions | provider plans & limits | 4, 7 |
| 12 | CRM, analytics & reports | aggregates & exports | 6–8 |
| 13 | Hardening & deployment | security, docs, CI, monitoring | all |

---

## Phase 0 — Foundation

**Goal:** a solid base so every later phase is fast and consistent.

**Tasks**
- Env validation (`config/env.ts`): extend the existing checks with `CORS_ORIGINS` (comma-separated list: website `:3000`, admin `:3001` — today there is a single `CORS_ORIGIN`, so the admin app is blocked) and `APP_URL`.
- Replace the hand-written CORS block with a whitelist (`cors` package); add `helmet`; add request id + path to the request log; rate limit on `/auth` (`express-rate-limit`).
- Add `ADMIN` to the `Role` enum (one tiny migration) so the seed can create the super admin. Admin sign-in, custom admin roles and permissions stay in Phase 1.
- Standard `audit()` **helper** with a logger-backed implementation (the `AuditLog` table + real storage come in Phase 2) and a `requireRole` shortcut for `ADMIN`.
- Upload pipeline: `utils/imageUpload.ts` only accepts jpg/png/webp today — add a document upload (PDF + images, Cloudinary `raw`/`auto`) with size and type limits, because verification documents (Phase 4) need PDFs.
- Seed script `prisma/seed.ts`: 1 super admin, 1 support admin, 10 customers, 5 providers (idempotent).
- Test harness with `node --test` + a test database; helper to create users per role and get tokens.
- `README`: how to run, migrate, seed.

**Done when:** `npm run dev`, `db:migrate`, seed, and `npm test` all pass on a clean clone.

> **Instruction for Claude:** "Phase 0 of BACKEND_ROADMAP.md. Read the existing backend first, then implement only the Phase 0 tasks, keep existing endpoints unchanged, and tell me what you changed."

---

## Phase 1 — Auth, accounts & roles

**Goal:** the admin app logs in against the real backend; users and staff are manageable.

**Models**
- `Account`: add `phone`, `avatarUrl`, `status` (`ACTIVE/INACTIVE/SUSPENDED`), `deletedAt`, `lastActiveAt`, `emailVerifiedAt`.
- `Role` enum → `CUSTOMER, PROVIDER, ADMIN` + `AdminRole` table for **custom admin roles** (`name`, `description`, `permissions Json`) and `Account.adminRoleId`.
- `Address` (customer): `label, line1, area, city, isDefault`.
- `PasswordResetToken`, `UserPreference` (notification toggles, privacy).

**Endpoints**
| Method & path | Who | Notes |
|---|---|---|
| `POST /auth/signup` · `signin` · `refresh` · `logout` | Pub | exists — extend with status checks (suspended users blocked) |
| `POST /auth/admin/signin` | Pub | only ADMIN accounts; returns role + permissions |
| `POST /auth/forgot-password` · `reset-password` | Pub | email token (log link in dev) |
| `GET/PATCH /me` · `PATCH /me/password` | C P A | profile + change password |
| `GET/POST/PATCH/DELETE /me/addresses` | C | |
| `GET/PATCH /me/preferences` | C P | |
| `GET /admin/customers` · `/:id` · `PATCH /:id/status` · `DELETE /:id` | A | search, status/city filter, sort, CSV export |
| `GET /admin/providers` · `/:id` · `PATCH /:id/status` | A | |
| `GET/POST/PATCH/DELETE /admin/staff` | A (super) | create admin users, assign role, activate/deactivate |
| `GET/POST/PATCH/DELETE /admin/roles` | A (super) | permission matrix (resource × action) |

**Rules:** permissions check = `role.permissions[resource].includes(action)`; super admin bypasses. Suspending a user revokes their refresh sessions.

**Frontend switch:** admin `signin` (replaces demo accounts), admin **Customers, Providers, Staff, Roles** pages; website **profile, addresses, settings**.

**Done when:** the admin signs in with seeded credentials, suspended customers cannot sign in, role permissions actually block an endpoint.

> **Instruction for Claude:** "Phase 1 of BACKEND_ROADMAP.md. Add the models/migration, then the endpoints in the table. Keep `/auth/*` backward compatible. Add tests for suspended-user login and permission denial. Then switch the admin Customers/Providers/Staff/Roles pages and the website profile/addresses/settings to the API."

---

## Phase 2 — Platform settings & audit logs

**Goal:** configurable rules (used by later phases) and a trustworthy audit trail.

**Models**
- `PlatformSetting` (`key` unique, `value Json`, `updatedBy`) — groups: general, commission, booking, payments, notifications, security, maintenance.
- `AuditLog`: `actorId, actorRole, action, entityType, entityId, entityLabel, metadata Json, ip, userAgent, createdAt`.

**Endpoints**
| Method & path | Who |
|---|---|
| `GET /admin/settings` · `PATCH /admin/settings/:group` | A |
| `GET /public/platform` (maintenance flag + message, enabled payment methods, currency) | Pub |
| `GET /admin/audit-logs` (filter actor/action/category/date, search, export) | A |
| `GET /admin/audit-logs/:id` (before/after diff) | A |

**Rules:** every `PATCH` stores a diff in `AuditLog`; settings are cached in memory and invalidated on update; maintenance mode makes public/customer write endpoints return `503` (admin exempt).

**Frontend switch:** admin **Settings**, **Audit logs**; website reads `/public/platform` for the maintenance banner.

**Done when:** changing commission in admin changes the value returned to other modules; the change appears in Audit logs with a diff.

> **Instruction for Claude:** "Phase 2 of BACKEND_ROADMAP.md. Implement settings + audit logs, wire the audit helper from Phase 0 into every existing admin mutation, switch admin Settings and Audit logs pages. Store the maintenance message as sanitized HTML (it comes from a rich-text editor)."

---

## Phase 3 — Categories

**Goal:** one taxonomy shared by all apps.

**Models:** `Category` (`name, slug, description (HTML), image, status, commissionRate, sortOrder`), `SubCategory` (`categoryId, name`), `CategoryRequest` (`providerId, name, reason, status, reviewedBy`).

**Endpoints**
| Method & path | Who |
|---|---|
| `GET /categories` (active only) · `GET /categories/:slug` | Pub |
| `GET/POST/PATCH/DELETE /admin/categories` · sub-category routes · `PATCH /admin/categories/reorder` | A |
| `PATCH /admin/categories/:id/status` (blocked/confirmed when services exist) | A |
| `GET/POST /provider/category-requests` · `PATCH /admin/category-requests/:id` | P / A |
| `PATCH /provider/categories/:id/toggle` (enable/disable for own business) | P |

**Rules:** disabling a category with services needs an explicit `force` flag from admin; commission 0–50 %; slug unique.

**Frontend switch:** admin **Categories**; provider **Categories**; website category pages and filters.

**Done when:** a category created in admin shows up in the website filter and the provider's "Add service" dropdown.

> **Instruction for Claude:** "Phase 3 of BACKEND_ROADMAP.md. Add the category models + endpoints, seed the existing categories from `CATEGORY_INFO`, and switch the admin, provider and website category UIs."

---

## Phase 4 — Business onboarding & verification

**Goal:** a provider can register a business; admin verifies it.

**Models**
- `BusinessProfile` (expand): `logoUrl, coverUrl, category, city, employees, rating, status (PENDING/VERIFIED/REJECTED/SUSPENDED), verifiedAt, workingDays, workingHours, isAcceptingOrders, serviceAreas String[]`, payout method details (encrypted at rest).
- `BusinessDocument`: `businessId, type (TRADE_LICENSE/NID/TIN), fileUrl, fileName, size, uploadedAt, status`.
- `VerificationEvent`: `businessId, title, by, note (HTML), tone, createdAt` (history timeline).
- `StaffMember`: `businessId, name, role, phone, email, status, avatarUrl, joinedAt`.
- `BusinessSettings` (hours per day, booking rules, pricing/tax, accepted payment methods, notification prefs) — same shape the provider "Business Settings" page already uses.

**Endpoints**
| Method & path | Who |
|---|---|
| `GET/PUT /provider/business` (profile) · `POST /provider/business/logo|cover` | P |
| `POST/DELETE /provider/business/documents` (re-upload ⇒ status back to PENDING) | P |
| `GET/PUT /provider/business/settings` | P |
| `GET/POST/PATCH/DELETE /provider/staff` | P |
| `GET /admin/businesses` · `/:id` (owner, services, orders summary, documents, history) | A |
| `GET /admin/verifications?status=` · `POST /admin/businesses/:id/verify|reject|suspend|reactivate` (note required for reject/suspend) | A |
| `GET/PUT /admin/businesses/:id/notes` | A |
| `GET /providers/:id` (public profile) | Pub |

**Rules:** unverified businesses cannot publish services; suspension hides all their services; every action appends a `VerificationEvent` + `AuditLog`.

**Frontend switch:** provider **Business Profile, Business Settings, Staff**; admin **Businesses, Verifications**; website **/providers/[id]**.

**Done when:** provider uploads documents → admin sees them → admin verifies → provider profile shows the verified badge.

> **Instruction for Claude:** "Phase 4 of BACKEND_ROADMAP.md. Expand BusinessProfile and add documents/events/staff/settings. Business description and verification notes are HTML (sanitize on write). Then switch the provider and admin pages listed."

---

## Phase 5 — Services & moderation

**Goal:** the real catalogue, searchable by customers, moderated by admin.

**Models:** `Service` (expand): `categoryId, subCategoryId, duration, status (DRAFT/PENDING_APPROVAL/PUBLISHED/SUSPENDED), flagReason, isFeatured, ratingAvg, ratingCount, ordersCount, deletedAt`; `ServiceImage` (`serviceId, url, sortOrder`); `ServiceHighlight` (`type: INCLUDED|EXCLUDED|FEATURE`, `text`); `Favorite` (`customerId, serviceId`); `ModerationNote`.
`description` is **HTML** (Quill) — sanitize on write.

**Endpoints**
| Method & path | Who |
|---|---|
| `GET /services` — search, category, subcategory, location/area, price range, rating, duration, availability, verified-only, sort (popular/price/newest), pagination | Pub |
| `GET /services/:id` (+ related) | Pub |
| existing `/service/my-services`, `create-service`, `update-service/:id`, `delete-service/:id` — keep, extend payload (images, highlights, category) | P |
| `PATCH /provider/services/:id/availability` | P |
| `POST/DELETE /me/favorites/:serviceId` · `GET /me/favorites` | C |
| `GET /admin/services` · `/:id` | A |
| `POST /admin/services/:id/approve|reject|request-changes|suspend|unpublish|reinstate|feature` (reason as HTML) | A |
| `GET /admin/moderation/queue` (pending + reported, with automatic checks: price outlier, duplicate title, <2 images, short description) | A |

**Rules:** new/edited services by unverified or edited-after-publish businesses go to `PENDING_APPROVAL`; price > 0; max images; only the owner edits.

**Frontend switch:** provider **All Services / Add / Edit / Details** (turn on `NEXT_PUBLIC_USE_BACKEND_SERVICES`), website **/services, /services/[id], favorites**, admin **Services, Service details, Moderation**.

**Done when:** provider creates a service → it appears in admin moderation → admin approves → customer finds it via search filters.

> **Instruction for Claude:** "Phase 5 of BACKEND_ROADMAP.md. Expand Service + add images/highlights/favorites/moderation. Port the search/filter logic from the website `ServiceResults` and the automatic checks from the admin `ModerationQueue` into the backend. Switch the three apps' service pages."

---

## Phase 6 — Orders & bookings

**Goal:** the complete booking lifecycle.

**Models:** `Order` (expand): `number` (human, e.g. `ORD-10482`), `providerId, scheduledAt, slot, addressId/addressSnapshot, notes, amount, platformFee, tax, total, paymentStatus, assignedStaffId`, status `PENDING → CONFIRMED → IN_PROGRESS → COMPLETED` (+ `CANCELLED`, `NO_SHOW`); `OrderEvent` (timeline); `Availability` (provider weekly slots + blocked dates); `RescheduleRequest`.

**Endpoints**
| Method & path | Who |
|---|---|
| `GET /services/:id/slots?date=` (respects business hours, daily limit, buffer, min-notice) | C |
| `POST /orders` (validates slot, snapshot price) | C |
| `GET /me/orders` · `/:id` · `POST /orders/:id/cancel` · `/reschedule` | C |
| `GET /provider/orders` · `/:id` · `POST /orders/:id/accept|decline|start|complete` | P |
| `GET/PUT /provider/calendar/availability` · `GET /provider/calendar?from&to` | P |
| `GET /admin/orders` · `/:id` · `POST /admin/orders/:id/cancel|note` · `GET /admin/bookings/calendar` | A |

**Rules:** state machine enforced server-side with an allowed-transitions map; cancellation window and auto-complete days come from Phase 2 settings; every transition writes `OrderEvent` (+ notification in phase 9).

**Frontend switch:** website **/book, my-orders, bookings, calendar**; provider **Orders, Order details, Booking Calendar**; admin **Orders, Bookings**.

**Done when:** customer books → provider accepts → completes → all three apps show the same order and timeline.

> **Instruction for Claude:** "Phase 6 of BACKEND_ROADMAP.md. Implement the order state machine with an explicit transitions map and tests for every illegal transition. Remove the temporary `ordersDemo` fallback only after the provider pages work against the API."

---

## Phase 7 — Payments, refunds, commissions & payouts

**Goal:** money moves correctly and is fully traceable.

**Models:** `Payment` (`orderId, method CARD|BKASH|NAGAD|CASH, provider gateway ref, status PENDING|PAID|FAILED|REFUNDED, amount, receiptNo`), `Refund` (`paymentId, amount, reason HTML, status REQUESTED|APPROVED|REJECTED|PROCESSED, decidedBy`), `CommissionRule` (category/provider overrides on top of category rate), `LedgerEntry` (double-entry style: customer payment, platform commission, provider earning, refund, payout), `Payout` (`providerId, amount, status, method, requestedAt, processedAt, reference`), `PayoutMethod`.

**Endpoints**
| Method & path | Who |
|---|---|
| `POST /payments/checkout` (creates gateway session / marks cash) · `POST /payments/webhook` | C / gateway |
| `GET /me/payments` · `GET /payments/:id/receipt` (PDF/HTML) | C |
| `POST /orders/:id/refund-request` | C |
| `GET /provider/earnings` (balance, pending, lifetime, by-service, monthly) · `GET /provider/transactions` | P |
| `GET/POST/PATCH /provider/payout-methods` · `POST /provider/payouts` (min amount & schedule from settings) | P |
| `GET /admin/payments` · `/refunds` (+approve/reject) · `/commissions` (rules CRUD, earnings report) · `/payouts` (approve/reject/mark paid) | A |

**Rules:** commission = override ▶ category rate ▶ default setting; provider balance becomes withdrawable only after `COMPLETED`; refunds write reversing ledger entries; gateway webhooks are idempotent and signature-verified. Start with a **sandbox** gateway (SSLCommerz / bKash sandbox or Stripe test mode).

**Frontend switch:** website **checkout, payment history**; provider **Earnings, Transactions, Payouts**; admin **Payments, Refunds, Commissions, Payouts**.

**Done when:** a paid order shows correct commission in admin, provider balance increases on completion, a refund reverses it, ledger always sums to zero.

> **Instruction for Claude:** "Phase 7 of BACKEND_ROADMAP.md. Design the ledger first and show me the schema before coding. Use a sandbox gateway behind an interface so it can be swapped. Add tests that the ledger balances after pay → complete → refund → payout."

---

## Phase 8 — Reviews

**Models:** `Review` (`orderId unique, customerId, serviceId, providerId, rating 1–5, text, status VISIBLE|HIDDEN|FLAGGED, reportedReason`), `ReviewReply` (provider), `ReviewReport`.

**Endpoints**
| Method & path | Who |
|---|---|
| `GET /services/:id/reviews` · `GET /providers/:id/reviews` | Pub |
| `POST /orders/:id/review` (only completed, once) · `PATCH/DELETE /reviews/:id` (within edit window) | C |
| `GET /provider/reviews` · `POST /reviews/:id/reply` · `POST /reviews/:id/report` | P |
| `GET /admin/reviews` (rating/status filter, flagged keywords) · `PATCH /admin/reviews/:id/hide|show|dismiss-report` | A |

**Rules:** recalculate `ratingAvg/ratingCount` on service & business in a transaction; flagged-keyword list in settings.

**Frontend switch:** website **my reviews, service page reviews**; provider **Reviews**; admin **Reviews**.

> **Instruction for Claude:** "Phase 8 of BACKEND_ROADMAP.md. Reviews with aggregate rating maintenance; show the transaction that updates the aggregates."

---

## Phase 9 — Notifications & messages

**Models:** `Notification` (`userId, type BOOKING|PAYMENT|MESSAGE|REVIEW|REFUND|SYSTEM, title, body, href, readAt`), `Conversation` (`customerId, providerId, orderId?`), `Message` (`conversationId, senderId, body, readAt`), `OutboxEmail/SMS` (queue).

**Endpoints**
| Method & path | Who |
|---|---|
| `GET /me/notifications` · `PATCH /me/notifications/read-all|:id/read` · `DELETE /me/notifications/:id` | C P A |
| `GET/POST /conversations` · `GET /conversations/:id/messages` · `POST /conversations/:id/messages` · `PATCH …/read` | C P |
| `POST /admin/notifications/broadcast` | A |
| realtime: `GET /me/stream` (SSE) or Socket.IO | C P A |

**Rules:** a notification is created by a small `notify(userId, type, payload)` helper called from earlier phases (orders, payments, reviews, support); respects user preferences (Phase 1); email/SMS go through a queue with retry (SMTP/Nodemailer + an SMS provider).

**Frontend switch:** website **Messages, Notifications**; provider **Messages, Notifications**; header bell dropdowns in all dashboards.

> **Instruction for Claude:** "Phase 9 of BACKEND_ROADMAP.md. Add `notify()` and call it from the existing order/payment/review transitions. Realtime via SSE first (simpler), keep it behind an interface."

---

## Phase 10 — Support & disputes

**Models:** `Ticket` (`number, requesterId, requesterType, category, priority LOW..URGENT, status OPEN|IN_REVIEW|RESOLVED|CLOSED, assigneeId, orderId?, slaDueAt`), `TicketMessage` (HTML body, `isInternal`, attachments), `CannedReply`, `Dispute` (`orderId, raisedBy, reason, status OPEN|UNDER_REVIEW|ESCALATED|RESOLVED, resolution (refund/partial/dismiss), resolutionNote HTML, slaDueAt`), `DisputeMessage`, `DisputeEvidence`.

**Endpoints**
| Method & path | Who |
|---|---|
| `POST /tickets` · `GET /me/tickets` · `GET /tickets/:id` · `POST /tickets/:id/messages` | C P |
| `POST /orders/:id/dispute` · `GET /me/disputes` · `POST /disputes/:id/evidence|messages` | C P |
| `GET /admin/tickets` (filters, SLA) · `PATCH …/assign|status|priority` · `POST …/reply` (+ internal notes) · canned replies CRUD | A |
| `GET /admin/disputes` · `/:id` · `POST …/escalate|resolve` (resolve can trigger a Phase 7 refund) | A |

**Rules:** SLA clocks from settings; resolving a dispute with refund calls the refund service in a transaction; all replies/notes stored as sanitized HTML.

**Frontend switch:** website **Help & Support**; provider **Help & Support**; admin **Support, Disputes**.

> **Instruction for Claude:** "Phase 10 of BACKEND_ROADMAP.md. Ticket + dispute modules sharing a message component; dispute resolution must call the refund service."

---

## Phase 11 — Subscriptions

**Models:** `Plan` (`name, price, interval, features Json, limits (services, staff), description HTML, isActive`), `Subscription` (`providerId, planId, status TRIALING|ACTIVE|EXPIRED|CANCELLED, currentPeriodEnd`), `SubscriptionInvoice`.

**Endpoints:** `GET /plans` (Pub) · `GET/POST /provider/subscription` (subscribe, change, cancel) · `GET/POST/PATCH /admin/plans` · `GET /admin/subscriptions` (revenue, churn).

**Rules:** plan limits enforced in Phases 4/5 (max services / staff); expiry job downgrades to free plan.

**Frontend switch:** admin **Subscriptions**; provider plan/billing section.

> **Instruction for Claude:** "Phase 11 of BACKEND_ROADMAP.md. Add plans/subscriptions and enforce limits with a reusable `assertWithinPlan(providerId, resource)`."

---

## Phase 12 — CRM, analytics & reports

**Models:** `CustomerNote`, `FollowUp`, `CustomerSegment` (computed, not stored — VIP / Regular / New / At-risk / Lapsed rules in settings).

**Endpoints**
| Method & path | Who |
|---|---|
| `GET /provider/customers` · `/:id` (orders, lifetime value) | P |
| `GET/POST /provider/crm/:customerId/notes|follow-ups` · `GET /provider/crm/segments` | P |
| `GET /provider/analytics?range=` (views, bookings, conversion funnel, revenue, top services, geography) | P |
| `GET /admin/overview` (KPIs, trends, needs-attention counts) | A |
| `GET /admin/reports/:type?range=` (revenue, orders, providers, categories, funnel) + `?format=csv` | A |

**Rules:** build with SQL aggregates / Prisma `groupBy`; add indexes on `(status, createdAt)`, `(providerId, createdAt)`; cache heavy queries for 1–5 minutes; service views tracked in a lightweight `ServiceView` table.

**Frontend switch:** provider **Customer List, CRM, Analytics**; admin **Overview, Reports**.

> **Instruction for Claude:** "Phase 12 of BACKEND_ROADMAP.md. Replace the generated dummy analytics with aggregate queries; show me the SQL/Prisma for each KPI and the indexes you add."

---

## Phase 13 — Hardening & deployment

- Security review: input validation everywhere, HTML sanitizer on every rich-text field, file-type checks, IDOR tests (user A cannot read user B's data), rate limits, secure cookies/CSRF if cookies are used, secrets rotation, password policy from settings.
- Performance: pagination caps, N+1 review, DB indexes, connection pooling for Neon.
- Observability: structured logs, request ids, error tracking, health/readiness endpoints.
- Docs: OpenAPI/Swagger generated from the zod schemas; Postman collection.
- CI: typecheck + tests + `prisma migrate deploy` on staging; seed for demo environments.
- Backups & migrations playbook; `.env.example` complete.

> **Instruction for Claude:** "Phase 13 of BACKEND_ROADMAP.md. Do a security and IDOR review of every module, list findings by severity first, then fix them."

---

## 4. How to run a phase with Claude (template)

1. Open this file and pick the next phase.
2. Say: *"Start Phase N from BACKEND_ROADMAP.md. First show me the Prisma schema changes and the endpoint list, wait for my OK, then implement."*
3. After the code: *"Run typecheck + tests and tell me exactly what passed."*
4. Then: *"Switch the frontend pages listed for Phase N to the API and keep the dummy fallback behind the flag."*
5. Test in the browser yourself, tick the **Done when** line, commit, move on.

## 5. Progress tracker

| Phase | Backend done | Frontend switched | Tested |
|---|---|---|---|
| 0 Foundation | ☑ | — | ☑ (20 tests, incl. DB tests) |
| 1 Auth, accounts & roles | ☑ | ☑ (behind flags — see README) | ☑ (39 tests, incl. DB tests) |
| 2 Settings & audit logs | ☑ | ☑ (behind flags — see README) | ☑ (50 tests, incl. DB tests) |
| 3 Categories | ☑ | ☑ (behind flags — see README) | ☑ (61 tests, incl. DB tests) |
| 4 Business & verification | ☑ | ☑ (behind flags — see README) | ☑ (72 tests, incl. DB tests) |
| 5 Services & moderation | ☑ | ☑ (behind flags — see README) | ☑ (94 tests, incl. DB tests) |
| 6 Orders & bookings | ☑ | ☑ (behind flags — see README) | ☑ (116 tests, incl. DB tests) |
| 7 Payments & payouts | ☑ | ☑ (behind flags — see README) | ☑ (141 tests, incl. DB tests) |
| 8 Reviews | ☑ | ☑ (behind flags — see README) | ☑ (152 tests, incl. DB tests) |
| 9 Notifications & messages | ☑ | ☑ (behind flags — see README) | ☑ (164 tests, incl. DB tests) |
| 10 Support & disputes | ☑ | ☑ (behind flags — see README) | ☑ (170 tests, incl. DB tests) |
| 11 Subscriptions | ☑ | ☑ (behind flags — see README) | ☑ (180 tests, incl. DB tests) |
| 12 CRM, analytics & reports | ☑ | ☑ (behind flags — see README) | ☑ (187 tests, incl. DB tests) |
| 13 Hardening & deployment | ☑ | — | ☑ (route audit + hardening tests, incl. DB tests) |
