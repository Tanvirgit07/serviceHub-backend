# Reusable Backend Template

নতুন backend project শুরু করার সময় একই configuration ও utility বারবার লিখতে না হয়—সেই উদ্দেশ্যে এই template। Clone করে PostgreSQL connection সেট করবে, তারপর নিজের business features যোগ করবে।

**Stack:** TypeScript · Express 5 · Prisma 7 · PostgreSQL · Multer · Cloudinary

Business module ও database model ইচ্ছাকৃতভাবে খালি। Health checks এবং common backend utilities প্রস্তুত আছে।

📖 **[সম্পূর্ণ ব্যবহার নির্দেশিকা — setup, commands, reusable helpers ও feature examples](docs/backend-guide.bn.md)**

## Phase 0 — ভিত্তি (CORS, নিরাপত্তা, seed, টেস্ট)

| কাজ | কমান্ড / ফাইল |
|---|---|
| ডাটাবেস মাইগ্রেশন (এর মধ্যে `ADMIN` রোল) | `npm run db:migrate` (dev) · `npm run db:deploy` (production) |
| Seed: ১ অ্যাডমিন + ১০ কাস্টমার + ৫ প্রোভাইডার (বারবার চালালেও ডুপ্লিকেট হয় না) | `npm run db:seed` — অ্যাডমিন: `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` (dev ডিফল্ট `admin@servicehub.com` / `Admin@12345`; production-এ পাসওয়ার্ড বাধ্যতামূলক) |
| ডাটাবেস ছাড়া টেস্ট (CORS, helmet, request id, RBAC, rate limit, env) | `npm test` |
| ডাটাবেসসহ সব টেস্ট (আলাদা ডকার Postgres, আসল ডেটা ছোঁয়া হয় না) | `npm run testdb:up` → `npm run test:db` → `npm run testdb:down` |
| টাইপ-চেক (src + tests + seed) | `npm run typecheck` |

- **CORS:** `CORS_ORIGINS` (কমা দিয়ে আলাদা, ডিফল্ট `:3000` ও `:3001`)। তালিকার বাইরের origin ব্রাউজার থেকে ব্লক।
- **নিরাপত্তা:** `helmet`, `/auth/*`-এ rate limit, JSON বডি সর্বোচ্চ 1 MB, production-এ ভেতরের error dump বন্ধ।
- **প্রতি রিকোয়েস্টে `X-Request-Id`** (response header ও লগ দুটোতেই)।
- **নতুন helper:** `requireAdmin` (`middlewares/authorize.middleware.ts`), `audit()` (`utils/audit.ts`, Phase 2-এ টেবিলে লিখবে), `uploadDocument` + `documentUpload` (PDF/ছবি)।
- **টেস্টে আসল ডাটাবেস সুরক্ষিত:** `tests/setup.ts` সবসময় `DATABASE_URL` বদলে `TEST_DATABASE_URL` (বা একটা dummy URL) বসায়।

## Phase 1 — Auth, accounts & roles

| বিষয় | বিবরণ |
|---|---|
| নতুন migration | `npm run db:migrate` (dev) — `Account` কলাম, `AdminRole`, `Address`, `PasswordResetToken`, `UserPreference` |
| Seed | `npm run db:seed` — ৫টা বিল্ট-ইন রোল, `admin@servicehub.com` (Super Admin) ও `support@servicehub.com` (Support); dev পাসওয়ার্ড `Admin@12345` / `Support@12345` |
| Admin sign-in | `POST /auth/admin/signin` (শুধু ADMIN) · সাধারণ `/auth/signin` অ্যাডমিনকে ৪০৩ দেয় |
| পাসওয়ার্ড রিসেট | `POST /auth/forgot-password` → `POST /auth/reset-password`। ইমেইল সার্ভিস Phase 9-এ; dev/test-এ লিংক লগে আসে ও `devResetToken` হিসেবে ফেরত যায় |
| নিজের অ্যাকাউন্ট | `GET/PATCH /me` · `PATCH /me/password` · `POST /me/avatar` · `/me/addresses` · `/me/preferences` |
| অ্যাডমিন | `/admin/customers` (+ `export`, `bulk-status`) · `/admin/providers` · `/admin/staff` (+ `resend-invite`) · `/admin/roles` |
| RBAC | `requirePermission(module, action)` — পারমিশন প্রতি রিকোয়েস্টে ডাটাবেস থেকে পড়া হয়, তাই রোল বদল সাথে সাথে কার্যকর; Super Admin সব পায় |
| সাসপেন্ড | সাসপেন্ড/নিষ্ক্রিয়/ডিলিট করলে সব refresh session বাতিল, আর চালু access token-ও `blockInactiveAccounts` মিডলওয়্যারে সাথে সাথে বন্ধ |
| সুরক্ষা | নিজেকে বদলানো যায় না · শেষ সক্রিয় Super Admin রক্ষিত · বিল্ট-ইন রোল মোছা/নাম বদল যায় না · রোল-বর্ণনা ও কারণ লেখা সংরক্ষণের আগে স্যানিটাইজ |

**ফ্রন্টএন্ড সুইচ** (প্রতিটার ডিফল্ট বন্ধ = ডামি ডেটা):
- অ্যাডমিন অ্যাপ: `NEXT_PUBLIC_ADMIN_BACKEND_AUTH=true` (আসল সাইন-ইন), `NEXT_PUBLIC_ADMIN_BACKEND_USERS=true` (Customers, Providers, Staff, Roles) — দেখুন `serviceHub-dashboard/.env.example`
- ওয়েবসাইট: `NEXT_PUBLIC_USE_BACKEND_ACCOUNT=true` (Profile, Addresses, Settings, forgot/reset password)

## Phase 2 — Settings, audit logs ও maintenance mode

| বিষয় | কী আছে |
|---|---|
| Settings | `GET /admin/settings`, `PATCH /admin/settings/:group` (general, commission, booking, payments, notifications, security, maintenance)। Permission: `Settings` view/edit। মেমরি cache, update-এ invalidate; অন্য module `getSetting("commission")` দিয়ে পড়ে |
| Audit logs | `GET /admin/audit-logs` (+ `/export` CSV, `/:id` before/after)। Permission: `Reports` view। API দিয়ে শুধু পড়া যায়; password/token কখনো সংরক্ষিত হয় না |
| Audit wiring | সব admin mutation + admin sign-in (সফল/ব্যর্থ) `AuditLog`-এ লেখে; audit ব্যর্থ হলে request ভাঙে না |
| Maintenance | চালু থাকলে customer/provider **write** → `503`। `/auth`, `/health`, `/public`, `/admin` ও ADMIN token exempt |
| Public | `GET /public/platform` — maintenance flag/message, currency, চালু payment method |

নতুন migration: `20261127031831_phase2_settings_audit` → `npm run db:migrate` চালাও; `npm run db:seed` ডিফল্ট settings বসায় (আগের মান overwrite করে না)।

**ফ্রন্টএন্ড সুইচ:** অ্যাডমিন `NEXT_PUBLIC_ADMIN_BACKEND_AUDIT=true`, `NEXT_PUBLIC_ADMIN_BACKEND_SETTINGS=true`; ওয়েবসাইট `NEXT_PUBLIC_USE_BACKEND_PLATFORM=true` (maintenance banner)।

## Phase 3 — Categories

| বিষয় | কী আছে |
|---|---|
| Public | `GET /categories`, `GET /categories/:slug` — শুধু active, লগইন লাগে না |
| Admin | `/admin/categories` CRUD, `/:id/status`, `/reorder`, sub-category route, `POST /admin/categories/image` (আপলোড)। Permission: `Services` |
| Requests | provider `POST /provider/category-requests` → admin `PATCH /admin/category-requests/:id` (approve করলে category তৈরি হয়, reject-এ note লাগে) |
| Provider | `GET /provider/categories`, `PATCH /provider/categories/:id/toggle` — বন্ধ করলে ওই category-তে **নতুন** service বানানো যায় না, পুরনো service থাকে |
| নিয়ম | slug/নাম unique · commission 0–50% (খালি = Settings-এর default) · service থাকলে disable-এ `force`, delete বন্ধ · description sanitize · প্রতিটি admin কাজ audit হয় |
| Service | `categoryId` / `subCategoryId` (Phase 5 থেকে নতুন service-এ category বাধ্যতামূলক) · `getCommissionRate(categoryId)` = category rate ▶ platform default |
| ছবি | admin **আপলোড** (Cloudinary) বা **https লিংক** — দুটোই। আপলোডের জন্য `.env`-এ `CLOUDINARY_CLOUD_NAME/API_KEY/API_SECRET` বসাতে হবে; না থাকলে `503` + "লিংক ব্যবহার করুন" বার্তা |

Migration: `20261127033525_phase3_categories` → `npm run db:migrate`; `npm run db:seed` ৫টা starter category বসায় (আগের মান overwrite করে না)।

**ফ্রন্টএন্ড সুইচ:** অ্যাডমিন `NEXT_PUBLIC_ADMIN_BACKEND_CATEGORIES=true`; ওয়েবসাইট/provider `NEXT_PUBLIC_USE_BACKEND_CATEGORIES=true`।

## Phase 4 — Business onboarding ও verification

| বিষয় | কী আছে |
|---|---|
| Provider | `GET/PUT /provider/business` (প্রথমবার PUT-এ ব্যবসা তৈরি, status `PENDING`) · `POST /provider/business/logo\|cover` · `POST/DELETE /provider/business/documents` (PDF/ছবি) · `GET/PUT /provider/business/settings` · `/provider/staff` CRUD |
| Admin | `GET /admin/businesses`, `/:id` · `GET /admin/verifications?status=` (queue + attempt + শেষ সিদ্ধান্ত) · `POST /admin/businesses/:id/verify\|reject\|suspend\|reactivate` · `GET/PUT /admin/businesses/:id/notes`। Permission: `Businesses` |
| Public | `GET /providers/:id` — শুধু **VERIFIED**; business id বা owner account id দুটোই চলে |
| State machine | verify/reject: PENDING থেকে · suspend: VERIFIED/PENDING থেকে · reactivate: SUSPENDED থেকে (আগে verified ছিল না হলে PENDING-এ ফেরে) · অন্য সব `409` |
| নিয়ম | verify-এ কমপক্ষে ১টা document লাগে · reject/suspend-এ কারণ (note) বাধ্যতামূলক, provider সেটা দেখে · একই ধরনের document আবার দিলে পুরনোটা বদলে যায়; REJECTED ব্যবসা, বা VERIFIED ব্যবসার document বদলালে আবার PENDING · SUSPENDED শুধু admin খুলতে পারে |
| গোপনীয়তা | `adminNote` provider/public কখনো পায় না · সব HTML sanitize · প্রতিটি সিদ্ধান্তে `VerificationEvent` + `AuditLog` |
| Helper | `isBusinessVerified(accountId)` — Phase 5 এটা দিয়ে "unverified business service publish করতে পারবে না" নিয়ম বসাবে |

ফাইল আপলোডের জন্য `.env`-এ Cloudinary-র তিনটি key লাগে; না থাকলে `503` + পরিষ্কার বার্তা।
Migration: `20261127035210_phase4_business` → `npm run db:migrate`; seed ৫টা demo ব্যবসাকে VERIFIED করে।
**বাকি (পরের phase-এ):** payout method (Phase 7), rating (Phase 8)।

## Phase 5 — Service catalogue ও moderation

| বিষয় | কী আছে |
|---|---|
| Public | `GET /services` (search, `categoryId`/`category` slug, `subCategoryId`, `area`, দাম, `rating`, `duration=quick\|standard\|long`, `available`, `verified` (ডিফল্ট true), `sort=popular\|price_asc\|price_desc\|newest\|rating`, pagination) · `GET /services/:id` (+ gallery, highlights, provider card, related)। শুধু **PUBLISHED** + **VERIFIED** ব্যবসা; SUSPENDED ব্যবসার সব service query-তেই লুকায় |
| Provider | `/provider/services` CRUD (+ `POST /:id/submit`, `PATCH /:id/availability`, `POST /:id/images` (max ৮, ৫MB), `DELETE /:id/images/:imageId`, `PUT /:id/images/order`) · পুরনো `/service/*` route একই থাকল (payload বাড়ল: `categoryId` এখন বাধ্যতামূলক) |
| Customer | `POST/DELETE /me/favorites/:serviceId` (idempotent), `GET /me/favorites`, `GET /me/favorites/ids` — service private হলে লুকায়, row থাকে |
| Admin | `GET /admin/services`, `/:id` · `POST /admin/services/:id/approve\|reject\|request-changes\|suspend\|unpublish\|reinstate\|feature` · `GET/POST /:id/notes` · `GET /admin/moderation/queue`। Permission: `Services` |
| Status | `DRAFT → PENDING_APPROVAL → PUBLISHED ⇄ SUSPENDED`। approve: PENDING থেকে · reject/request-changes: PENDING → DRAFT (কারণ বাধ্যতামূলক) · suspend: PUBLISHED থেকে · unpublish: PUBLISHED → DRAFT · reinstate: SUSPENDED থেকে · অন্য সব `409` |
| নিয়ম | unverified ব্যবসা শুধু DRAFT রাখতে পারে (`submit` → `403`) · verified-এর নতুন service `PENDING_APPROVAL` · PUBLISHED service-এর title/description/দাম/category/ছবি বদলালে আবার review, availability/duration/highlights বদলালে না · দাম > 0 · delete = soft delete (চলমান order থাকলে `409`) |
| Moderation queue | স্বয়ংক্রিয় check: দাম category median-এর >২× বা <০.৪× (কমপক্ষে ৩টা published peer) · একই provider+category-তে একই রকম title · ২টার কম ছবি · ৪০ অক্ষরের কম description। প্রতিটি সিদ্ধান্তে `ModerationNote` + `AuditLog` (SERVICE) |
| গোপনীয়তা | notes শুধু admin দেখে · `flagReason` শুধু মালিক provider দেখে, public কখনো না · description/reason sanitize হয় |
| ordersCount | `Order` row গুনে বের করা হয় (আলাদা counter নেই); `ratingAvg/ratingCount` Phase 8 হালনাগাদ করবে |

Migration: `20261127041846_phase5_services` → `npm run db:migrate`; `npm run db:seed` ৫টা demo ব্যবসার জন্য ১০টা PUBLISHED service (ছবি + highlights সহ) বসায়, আগে থাকলে বসায় না।
ছবি আপলোডে Cloudinary লাগে; না থাকলে `503`।
**ফ্রন্টএন্ড সুইচ:** provider `NEXT_PUBLIC_USE_BACKEND_SERVICES=true`; ওয়েবসাইট /services, /services/[id], favorites; অ্যাডমিন Services ও Moderation।

## Phase 6 — Order ও booking

| বিষয় | কী আছে |
|---|---|
| Slots | `GET /services/:id/slots?date=YYYY-MM-DD` (public) → `[{start,end,label,available,reason?}]`। সময় platform timezone (`general.timezone`)-এ; business hours + provider-এর weekly override, blocked date, `maxPerDay`, `bufferMinutes`, `minNoticeHours`, platform `maxAdvanceDays`, service `duration` ও আগের booking মানা হয়। `reason`: `min_notice\|too_far\|blocked\|day_full\|booked` |
| Customer | `POST /orders` (`serviceId, scheduledAt, addressId, notes?, paymentMethod?` — দাম client থেকে কখনো নেয় না, extra field `400`) · `GET /me/orders` (`status` (comma), `search`, `sort`, `from/to`, pagination, `meta.counts`) · `GET /me/orders/:id` (+ timeline) · `POST /orders/:id/cancel` · `POST /orders/:id/reschedule` |
| Provider | `GET /provider/orders` (+counts), `/:id` · `POST /orders/:id/accept\|decline\|start\|complete\|no-show\|cancel` · `POST /provider/orders/:id/assign-staff` · `POST /provider/reschedules/:id/approve\|reject` · `GET/PUT /provider/calendar/availability`, `POST /provider/calendar/blocked-dates`, `DELETE …/:id` · `GET /provider/calendar?from&to` |
| Admin | `GET /admin/orders` (search, status, paymentStatus, provider/customer/service, তারিখ, sort, counts), `/:id` (সব timeline) · `POST /admin/orders/:id/cancel\|note` · `GET /admin/bookings/calendar`। Permission: `Orders` (view / edit) |
| State machine | **একটাই map** (`order.rules.ts`): `PENDING→CONFIRMED\|CANCELLED` · `CONFIRMED→IN_PROGRESS\|COMPLETED\|CANCELLED\|NO_SHOW` · `IN_PROGRESS→COMPLETED\|CANCELLED` · বাকি terminal। অবৈধ = `409`, state অপরিবর্তিত; একই order-এ একসাথে দুই সিদ্ধান্ত হলে conditional update-এ একটাই জেতে |
| Double booking | provider-ভিত্তিক Postgres advisory lock + transaction-এর ভেতরে slot আবার যাচাই (overlap ± buffer, capacity = active staff সংখ্যা, কমপক্ষে ১) |
| টাকা | `amount` (service দাম snapshot) + `platformFee` (Settings) + `tax` ((platform `taxRate` + business `taxPercent`)% of amount) + `travelFee` = `total`; সব `Decimal` |
| Cancel | customer শুধু PENDING/CONFIRMED; CONFIRMED order free-window-এর (platform ও business `cancellationHours`-এর বড়টা) ভেতরে cancel হলে `lateCancellation=true` (ফি Phase 7) |
| Reschedule | platform `allowReschedule` লাগে; provider approve করলে তবেই সময় বদলায় (slot আবার যাচাই); একটা order-এ একবারে একটাই PENDING request |
| Auto-confirm | business `autoAccept` **এবং** platform `requireProviderAccept=false` হলে `CONFIRMED`, নইলে `PENDING` |
| Job | `runOrderMaintenance()` (প্রতি ১০ মিনিট, শুধু `server.ts`-এ): `autoCompleteDays` পরে CONFIRMED/IN_PROGRESS → COMPLETED; ৪৮ ঘণ্টায় সাড়া না পেলে PENDING → CANCELLED (SYSTEM) |
| গোপনীয়তা | customer/provider শুধু নিজের order দেখে (অন্যেরটা `404`) · admin note `internal` event — customer/provider কখনো পায় না · text plain-text হিসেবে সংরক্ষিত |
| Timeline | `OrderEvent` প্রতিটি পরিবর্তনে; `notifyOrderEvent()` hook এখন খালি (Phase 9 ভরবে) · admin cancel/note audit হয় (`order.cancelled`, `order.note`) |
| পুরনো route | `/order/*` একই payload-এ চলে (এখন state machine ও ownership সহ); `GET /order/:id` আর যে-কারো জন্য খোলা নয় |

Migration: `20261127060000_phase6_orders` (sequence `order_number_seq` → `ORD-10001…`; পুরনো order-এ provider/দাম backfill + প্রথম timeline entry); `npm run db:seed` ৬টা demo order (`ORD-9001…`, সব অবস্থায়) বসায়।
**বাকি (পরের phase-এ):** payment status বদল ও refund (Phase 7), notification (Phase 9)।
**ফ্রন্টএন্ড সুইচ:** ওয়েবসাইট /book, my-orders, calendar; provider Orders, Order details, Booking Calendar; অ্যাডমিন Orders, Bookings।

## Phase 7 — Payment, refund, commission ও payout

| বিষয় | কী আছে |
|---|---|
| Checkout | `POST /payments/checkout` `{orderId, method: CARD\|BKASH\|NAGAD\|CASH}` — order নিজের হতে হবে (অন্যেরটা `404`); `CONFIRMED / IN_PROGRESS / COMPLETED` পরিশোধযোগ্য, `PENDING` শুধু platform `requireProviderAccept=false` হলে, `CANCELLED / NO_SHOW` কখনো না (`409`); method platform **এবং** business settings-এ চালু থাকতে হবে। টাকা সবসময় order snapshot (`total`) থেকে। অসমাপ্ত PENDING payment আবার ব্যবহার হয় (method বদলানো যায়); একই order-এ দুটো live payment হয় না (partial unique index + advisory lock) |
| Cash | `CASH` ⇒ payment `PENDING`, gateway session নেই; order **COMPLETED** হলে auto `PAID` (provider টাকা তুলেছে ধরা হয়)। Platform-এর পাওনা (commission + platform fee + tax) provider-এর balance থেকে **কেটে** নেওয়া হয় — balance ঋণাত্মক হতে পারে (`owed`), পরের online earning থেকে সমন্বয় হয় |
| Sandbox gateway | `PAYMENT_GATEWAY=sandbox` (ডিফল্ট)। `POST /payments/sandbox/complete` `{paymentId, cardNumber?}` — website-এর fake checkout page ব্যবহার করে: card-এর শেষ `0000` ⇒ failed, `1111` ⇒ pending, বাকি ⇒ success (wallet সবসময় success)। এটা নিজে signed event বানিয়ে **একই `processWebhook`** পথে পাঠায় — আলাদা shortcut নেই। `NODE_ENV=production`-এ `404` |
| Webhook | `POST /payments/webhook` — লগইন লাগে না, maintenance mode-এও চলে (server-to-server)। Header `X-ServiceHub-Signature: t=<unix>,v1=<hex HMAC-SHA256("<t>.<raw body>")>` (`PAYMENT_WEBHOOK_SECRET`, constant-time compare, ±`PAYMENT_WEBHOOK_TOLERANCE_SECONDS` (৩০০) বাইরে `401`)। **Idempotent**: event id `PaymentEvent`-এ unique — একই id দ্বিতীয়বার ⇒ `200 duplicate`, একবারই apply। Out-of-order: PAID-এর পর আসা `failed` উপেক্ষিত; FAILED-এর পর late `succeeded` গৃহীত; payment আগে commit না হলে `202 deferred` (record হয় না, redelivery-তে apply)। Raw body শুধু এই route-এ ধরা হয়, `express.json` অক্ষত |
| Customer | `GET /me/payments` (`status`/`method` comma, `search`, `from/to`, `sort`, pagination, `meta.counts/totals`) · `GET /me/payments/:id` (+refunds) · `GET /payments/:id/receipt` (HTML, `?format=json` — owner/finance only, paid হলে) · `POST /orders/:id/refund-request` `{reason (HTML), amount?}` · `GET /me/refunds` |
| Refund | শুধু paid order; `amount ≤ বাকি refundable`; একসময়ে একটাই open request (`REQUESTED/APPROVED`); paid order **cancel** হলে SYSTEM একটা full refund request খুলে দেয়। Admin approve ⇒ gateway refund (idempotency key = refund id) ⇒ এক transaction-এ `PROCESSED` + reversing ledger + payment/order status। Gateway ফেরালে approval **undo** (`REQUESTED` + `failureReason`, ledger অপরিবর্তিত, `502`), আবার approve করা যায়। Cash refund: gateway নেই, platform তার অংশ provider-কে ফেরত দেয় |
| Commission | `resolveCommission(categoryId, providerId)`: rule(provider+category) ▶ rule(provider) ▶ rule(category) ▶ `Category.commissionRate` ▶ Settings default। Rule-এ `active`, `startsAt/endsAt`; একই scope-এ overlapping active rule `409`। হিসাব শুধু service **দামের** উপর (fee/tax/travel বাদ), PAID হওয়ার মুহূর্তে snapshot (`Payment` + `Order.commissionRate/commissionAmount/providerEarning`), পরে বদলায় না। `getCommissionRate(categoryId, providerId?)` পুরনো signature-এ চলে |
| Provider | `GET /provider/earnings` (`balance{available,pending,reserved,owed,ledger}`, `lifetime`, `byService`, `monthly`) · `GET /provider/transactions` (ledger থেকে; `kind`, `bucket`, `direction`, `search`, `from/to`) · `GET/POST/PATCH/DELETE /provider/payout-methods` · `GET/POST /provider/payouts` |
| Payout | `POST /provider/payouts` `{amount, methodId}`: `amount ≥ commission.minPayout`, `≤ available`, method নিজের; `commission.payoutSchedule` অনুযায়ী প্রতি period-এ একটা (daily=দিন, weekly=সোম–রবি, biweekly=২ সপ্তাহের block, monthly=মাস, platform timezone; REJECTED গোনা হয় না)। Provider-ভিত্তিক advisory lock-এর ভেতরে balance যাচাই ⇒ parallel request over-withdraw করতে পারে না; open request (`REQUESTED/APPROVED/PROCESSING`) balance **reserve** করে। Admin `approve` → `mark-paid {reference}` (তখনই ledger-এ payout post, balance আবার যাচাই) / `reject {note}` |
| Payout method | `BANK` (bank name লাগে) · `BKASH/NAGAD` (BD mobile number)। হিসাব নম্বর/নাম **AES-256-GCM**-এ encrypt (`PAYOUT_ENCRYPTION_KEY`, owner-id AAD হিসেবে বাঁধা); response-এ শুধু `label`, `last4`, `masked` (`•••• 1234`)। Delete = soft; খোলা payout থাকলে `409`; প্রথমটা default |
| Admin | permission `Payments`: `GET /admin/payments` (+counts/totals, search, filters), `/:id` (breakdown, refunds, events, ledger), `/export` (CSV, formula-injection guard) · `GET /admin/refunds`, `/:id`, `POST …/approve\|reject` · `GET/POST/PATCH/DELETE /admin/commissions` (create/edit/delete permission) + `GET /admin/commissions/report` · `GET /admin/payouts`, `/:id`, `POST …/approve\|reject\|mark-paid` · `GET /admin/ledger` (read-only, filters) + `GET /admin/ledger/integrity`। প্রতিটি mutation-এ audit (`refund.approve\|approve_failed\|reject`, `payout.approve\|reject\|mark_paid`, `commission.create\|update\|delete`) before/after সহ |
| State machine | `payment.rules.ts`: Payment `PENDING→PAID\|FAILED`, `FAILED→PAID`, `PAID→PARTIALLY_REFUNDED\|REFUNDED`…; Refund `REQUESTED→APPROVED\|REJECTED`, `APPROVED→PROCESSED\|REQUESTED`; Payout `REQUESTED→APPROVED\|REJECTED`, `APPROVED→PROCESSING\|PAID\|REJECTED`। `Order.paymentStatus` **শুধু** payment service (`settle.ts`) বদলায়; order COMPLETED/CANCELLED হলে `applyTransition` ট্রানজ্যাকশনের ভেতরেই `onOrderStatusChanged` চলে |
| Seed | `npm run db:seed` demo order `ORD-9003` (PAID), `ORD-9004` (PAID + completed + pending partial refund), `ORD-9005` (PAID → cancelled → REFUNDED) এর payment ও ledger বসায় (idempotent) |

### Ledger design (double-entry)

Schema: `Payment`, `PaymentEvent`, `Refund`, `CommissionRule`, `LedgerEntry`, `Payout`, `PayoutMethod` (+ `Order.commissionRate/commissionAmount/providerEarning`)। টাকা সর্বত্র `Decimal(12,2)`; code-এ integer minor unit (`money.ts`)।

**Account chart** (`LedgerAccount`): `GATEWAY_CLEARING` (asset — গ্রাহকের টাকা, gateway/platform-এ) · `PLATFORM_REVENUE` (commission + platform fee) · `TAX_PAYABLE` (দেনা) · `PROVIDER_PENDING` (দেনা — paid, কিন্তু order এখনো COMPLETED নয়, তোলা যায় না) · `PROVIDER_PAYABLE` (দেনা — তোলার যোগ্য; ঋণাত্মক = provider platform-কে দেবে) · `PAYOUTS` (contra-asset — বেরিয়ে যাওয়া টাকা)।

প্রতিটি `LedgerEntry`: `transactionId` (এক business event-এর সব line), `kind`, `account`, `direction DEBIT\|CREDIT`, `amount > 0`, এবং `paymentId/orderId/refundId/payoutId/providerId`।

| Event | Debit | Credit |
|---|---|---|
| Online payment (T = total) | `GATEWAY_CLEARING` T | `PLATFORM_REVENUE` C+F · `TAX_PAYABLE` tax · `PROVIDER_PENDING` earning (order আগেই COMPLETED হলে সরাসরি `PROVIDER_PAYABLE`) |
| Order COMPLETED | `PROVIDER_PENDING` earning | `PROVIDER_PAYABLE` earning (আগে refund হয়ে থাকলে বাকিটুকু) |
| Cash collected (COMPLETED) | `PROVIDER_PAYABLE` C+F+tax | `PLATFORM_REVENUE` C+F · `TAX_PAYABLE` tax |
| Refund R (online) | `PLATFORM_REVENUE`, `TAX_PAYABLE`, `PROVIDER_PENDING\|PAYABLE` — R-এর আনুপাতিক ভাগ (শেষ ভাগ rounding শোষে) | `GATEWAY_CLEARING` R |
| Refund (cash) | `PLATFORM_REVENUE`, `TAX_PAYABLE` ভাগ | `PROVIDER_PAYABLE` |
| Payout paid | `PROVIDER_PAYABLE` | `PAYOUTS` |

C = commission, F = platform fee, earning = T − C − F − tax। **Invariants:** (১) `postTransaction` (একমাত্র লেখার পথ) caller-এর DB transaction-এর ভেতরে চলে এবং debit ≠ credit হলে লেখার আগেই ছুঁড়ে ফেলে; (২) DB-তে `DEFERRABLE INITIALLY DEFERRED` constraint trigger COMMIT-এ প্রতিটি `transactionId`-র debit = credit যাচাই করে; (৩) `amount > 0` CHECK; (৪) টেবিল append-only (UPDATE/DELETE trigger-এ বাধা) — ভুল শোধরাতে নতুন reversing transaction; (৫) `GET /admin/ledger/integrity` মোট debit/credit, অমিল transaction ও প্রতিটি account-এর অবস্থান দেখায় (`balanced: true`)।

### Plugging in a real gateway (SSLCommerz / bKash / Stripe …)

`src/modules/payments/gateway/gateway.ts`-এর `PaymentGateway` interface বাস্তবায়ন করে একটা class লেখো (`SandboxGateway` নমুনা): `createSession` (hosted checkout URL, metadata-তে আমাদের `paymentId`), `verifyWebhook` (gateway-র নিজস্ব signature/IPN যাচাই), `parseEvent` (`payment.succeeded\|failed\|pending`, `refund.succeeded`-এ অনুবাদ, gateway-র event id সহ), `refund` (idempotency key = refund id)। তারপর `env.ts`-এ নতুন `PAYMENT_GATEWAY` মান অনুমোদন করে `gateway.ts`-এর `active` সেট করো (বা boot-এ `setGateway(...)`)। Webhook route, ledger, idempotency, refund compensation অপরিবর্তিত থাকে। লাগবে: gateway-র **API key/secret + store id**, **webhook signing secret** (তাদের dashboard-এ webhook URL `https://<api>/api/v1/payments/webhook` দিতে হবে), success/cancel redirect URL (`APP_URL`), কোন currency/method চালু আছে তার অনুমোদন। সংশোধন লাগলে `payment.service.ts`-এর `payment.gateway !== gateway.name` পাহারা ও `webhook.signature.ts` (শুধু sandbox-এর স্কিমা) দেখো।

**Env:** `PAYMENT_GATEWAY` (ডিফল্ট `sandbox`) · `PAYMENT_WEBHOOK_SECRET` (production-এ বাধ্যতামূলক, ≥৩২ অক্ষর) · `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` (ডিফল্ট ৩০০) · `PAYOUT_ENCRYPTION_KEY` (production-এ বাধ্যতামূলক; `openssl rand -hex 32`)। dev/test-এ স্থির fallback চলে, production-এ নয়।

Migration: `20261127070000_phase7_payments` (number sequence `PAY-`, `RCT-`, `RF-`, `PO-`; CHECK constraint, partial unique index, ledger trigger)।
**ফ্রন্টএন্ড সুইচ:** ওয়েবসাইট checkout + payment history; provider Earnings, Transactions, Payouts; অ্যাডমিন Payments, Refunds, Commissions, Payouts।
**বাকি:** notification (Phase 9), dispute থেকে refund (Phase 10 — `refundService.request` ব্যবহার করবে), সত্যিকারের gateway adapter।

## Phase 8 — Review ও rating

| বিষয় | কী আছে |
|---|---|
| Model | `Review` (`orderId` **unique** — এক order-এ একটাই, `rating 1–5`, `text` plain ≤২০০০, `status VISIBLE\|HIDDEN\|FLAGGED`, `flaggedReason`, `hiddenReason`, `reportedReason`, `editedAt`, `deletedAt` soft delete), `ReviewReply` (review-পিছু একটা, ≤১০০০, create/replace), `ReviewReport` (`OPEN\|DISMISSED\|ACTIONED`)। `BusinessProfile`-এ নতুন `ratingAvg Decimal(3,2)` / `ratingCount` (`Service`-এর কলাম আগে থেকেই ছিল) |
| Aggregate | প্রতিটি create / edit / delete / hide / show **একই DB transaction**-এ service **ও** business-এর `ratingAvg/ratingCount` নতুন করে গোনে (`review.shared.ts` → `lockRatingTargets` + `recalcRatings`): আগে `Service` তারপর `BusinessProfile` row `FOR UPDATE` লক (দুই parallel review একে অপরের update হারাতে পারে না, deadlock-ও না), তারপর `aggregate(avg, count)` — incremental হিসাব নেই। শুধু `VISIBLE` ও `deletedAt = null` গোনা হয়। Seed আবার চালালে aggregate শুধরে যায় |
| Customer | `POST /orders/:id/review` `{rating, text?}` — নিজের **COMPLETED** order ছাড়া `404`/`409`, দ্বিতীয়বার `409` (parallel হলেও একটাই `201`)। `PATCH/DELETE /reviews/:id` — নিজের review, post-এর পর `reviews.editWindowDays` দিনের ভেতরে, নইলে `403`; delete = soft (order আবার review করা যায় না)। `GET /me/reviews` (+status, `canEdit`, `editableUntil`, reply) · `GET /me/reviews/pending` (COMPLETED কিন্তু review নেই) |
| Keyword filter | Settings গ্রুপ `reviews`: `editWindowDays` (ডিফল্ট ৭, ০ = edit বন্ধ), `flaggedKeywords` (trim + lower-case + dedupe, ≤১০০), `autoFlag`। Keyword মিললে review `FLAGGED` হয়ে জনসাধারণের কাছে ও গণনার বাইরে থাকে; edit-এ keyword ঢুকলেও `VISIBLE → FLAGGED`; admin-hide করা review author edit করলে `HIDDEN`ই থাকে। Author-কে কোন keyword তা বলা হয় না |
| Public | `GET /services/:id/reviews` · `GET /providers/:id/reviews` (business id বা owner account id) — `page,limit,rating,sort=newest\|highest\|lowest`; শুধু `VISIBLE`, অ-deleted, public service + `VERIFIED` business-এর; নাম `Anika R.` (e-mail কখনো না); `meta.summary{ratingAvg,ratingCount,distribution}` live গোনা। `/services`, `/services/:id`, `/providers/:id`-এ `ratingAvg/ratingCount` এখন আসল; provider card-এ business-এর rating |
| Provider | `GET /provider/reviews` (`status=VISIBLE\|HIDDEN`, `rating`, `replied`, `search`, `serviceId`; `meta.summary` + `counts`) — `FLAGGED` (অনিষ্পন্ন) দেখানো হয় না · `POST/DELETE /reviews/:id/reply` · `POST /reviews/:id/report {reason}` (review-পিছু provider-পিছু একটা OPEN, `409`)। অন্যের review-এ `404`; non-`VISIBLE` review-এ reply/report `409`। Report public কিছু বদলায় না |
| Admin | permission `Reviews`: `GET /admin/reviews` (`status, flagged, reported, rating, serviceId, providerId, search, sort`; `meta.counts{all,VISIBLE,HIDDEN,FLAGGED,openReports}`, `meta.summary`, `meta.settings` = keyword তালিকা) · `GET /admin/reviews/:id` (reports, order, reply) · `PATCH …/hide {reason ≥৩}` (`edit`; OPEN report-গুলো `ACTIONED`) · `PATCH …/show` (`approve`; FLAGGED approve বা HIDDEN ফেরত) · `PATCH …/dismiss-report {note?}` (`edit`; OPEN report `DISMISSED`, review অপরিবর্তিত)। আলাদা `action-report` নেই — hide-ই সেই action। প্রতিটিতে audit `review.hide\|show\|dismiss_report` before/after সহ। Keyword তালিকা বদলাতে `PATCH /admin/settings/reviews` (`Settings` permission) |
| Hook | `review.notify.ts` → `notifyReview("review.created\|replied\|hidden", review)` no-op; Phase 9 ভরবে |
| Seed | `ORD-9007…9010` নতুন COMPLETED demo order; ৫টা review (২টায় reply) ও aggregate (idempotent) |

Migration: `20261127080000_phase8_reviews`।
**ফ্রন্টএন্ড সুইচ (হয়ে গেছে):** `NEXT_PUBLIC_USE_BACKEND_REVIEWS=true` (ওয়েবসাইট `.env`) → My Reviews (`MyReviewsLive`), service ও provider page-এর review list (`PublicReviews`, rating bar ক্লিক করে ফিল্টার), provider Reviews (`ReviewsLive`, reply/report); `NEXT_PUBLIC_ADMIN_BACKEND_REVIEWS=true` (dashboard `.env.local`) → অ্যাডমিন Reviews।
**বাকি:** কিছু না (notification → Phase 9)।


## Phase 9 — Notification ও Message

| বিষয় | যা আছে |
|---|---|
| Model | `Notification` (`BOOKING\|PAYMENT\|MESSAGE\|REVIEW\|REFUND\|SYSTEM`, `href`, `event`, `readAt`), `Conversation` (customer ↔ provider জোড়া-পিছু **একটাই** thread; `customerUnread/providerUnread` counter), `Message` (plain text ≤২০০০), `Outbox` (`EMAIL\|SMS`, `PENDING\|SENT\|FAILED`, `attempts`, `nextAttemptAt`), `Broadcast` (অ্যাডমিন announcement ইতিহাস) |
| `notify()` | `src/modules/notifications/notify.ts` — commit-এর **পরে** ডাকা হয়, কখনো throw করে না (notification ফেল করলে order/payment আটকায় না)। User preference (Phase 1) মানে: `booking/payment/messages` বন্ধ থাকলে ওই type আসে না; `SYSTEM` ও `REVIEW` সবসময় আসে। E-mail শুধু `email` চালু থাকলে, SMS শুধু `sms` চালু + ফোন নম্বর থাকলে। Inactive/suspended account কিছু পায় না। `notifyAdmins(module, …)` শুধু ওই module-এ `view` permission-ওয়ালা অ্যাডমিনদের (super admin সহ) |
| কোথায় ডাকা হয় | **Order** timeline-এর প্রতিটি event (`order.notify.ts`: নিজের কাজের notification নিজে পায় না, internal note কখনো না) · **Review** (new → provider, flagged → admin, reply → customer, hide → customer+provider **কারণ ছাড়া**, report → admin) · **Payment** (online paid/failed → customer/provider) · **Refund** (request → admin, processed/rejected → customer/provider) · **Payout** (request → admin, approve/reject/paid → provider) · **Business verification** (verify/reject/suspend/reactivate → owner, নতুন document → admin) · **Service moderation** (সব সিদ্ধান্ত → provider, submit → admin) |
| Notification API | `GET /me/notifications` (`type`, `unread`, page; `meta.unread`) · `GET /me/notifications/unread-count` (`{notifications, messages}`) · `PATCH /me/notifications/read-all` · `PATCH /me/notifications/:id/read` · `DELETE /me/notifications/:id` — সব role (C/P/A), অন্যের id-তে `404` |
| Realtime | `GET /me/stream` — **SSE** (`ready`, `notification`, `unread`, `message`, `read` event; ২৫ সেকেন্ডে heartbeat; user-পিছু সর্বোচ্চ ৫ connection)। `realtime.ts`-এর `RealtimeHub` interface-এর পেছনে: **এখন in-memory (এক API process-এর জন্য)**; একাধিক instance চালালে Redis pub/sub দিয়ে `setRealtimeHub()` বদলাতে হবে (Phase 13 নোট)। Frontend `fetch` stream ব্যবহার করে (EventSource-এ Authorization header দেওয়া যায় না) |
| Message API | `GET /conversations` · `POST /conversations {participantId, orderId?, message?}` · `GET /conversations/:id` · `GET /conversations/:id/messages?before&limit` (পুরনো→নতুন) · `POST …/messages {body}` · `PATCH …/read` — শুধু CUSTOMER/PROVIDER |
| Message নিয়ম | Customer শুধু **VERIFIED** provider-কে (account id বা business id) লিখতে পারে। Provider শুধু যে customer-এর সাথে **অন্তত একটা order** আছে তাকে। Thread-এর বাইরের কেউ `404`। Tag মুছে যায়, খালি/২০০০+ অক্ষর `400`। অপর পক্ষ inactive হলে `409`। এক burst-এ একটাই bell entry (আগের message unread থাকলে নতুন notification হয় না)। Rate limit: ৪০/মিনিট |
| Broadcast | `POST /admin/notifications/broadcast {title, body, href?, audience ALL\|CUSTOMERS\|PROVIDERS\|ADMINS, channels[in_app,email]}` (`Settings → edit`) · `GET /admin/notifications/broadcasts`। `href` শুধু `/` দিয়ে শুরু path। ৫০০-র batch-এ পাঠায়; audit `notification.broadcast`। Email শুধু `email` চালু থাকা ব্যক্তিদের |
| E-mail | `Outbox` queue + worker (`outbox.ts`, ডিফল্ট ১৫ সেকেন্ড): পাঠাতে না পারলে exponential back-off (৩০স→১ঘণ্টা), `OUTBOX_MAX_ATTEMPTS` (৫) পর `FAILED`। Worker একাধিক process-এ নিরাপদ (row আগে claim হয়)। **SMTP key না থাকলে worker চলে না, row `PENDING` থাকে** — পরে key দিলে নিজেই চলে যাবে। **SMS সুবিধা বাদ দেওয়া হয়েছে** (শুধু e-mail ও অ্যাপের ভেতরের notification) |
| Test | `tests/phase9.notifications.test.ts` (১১টা) — order/review/payment hook, preference, IDOR, thread নিয়ম, unread counter, read receipt, paging, broadcast permission/audience/outbox, outbox retry→FAILED, SSE (শুধু নিজের stream-এ event) |

Migration: `20261127090000_phase9_notifications`।
**ফ্রন্টএন্ড সুইচ:** ওয়েবসাইট `.env` → `NEXT_PUBLIC_USE_BACKEND_NOTIFICATIONS=true` (customer ও provider-এর bell, Notifications, Messages, sidebar badge, "Message provider/customer" বাটন, `RealtimeProvider`); dashboard `.env.local` → `NEXT_PUBLIC_ADMIN_BACKEND_NOTIFICATIONS=true` (admin bell + নতুন `/notifications` পেজ: inbox ও announcement)।


## Phase 10 — Support ticket ও Dispute

| বিষয় | যা আছে |
|---|---|
| Model | `Ticket` (`TCK-4400…` sequence, `requesterRole`, `category`, `priority LOW..URGENT`, `status OPEN\|IN_REVIEW\|RESOLVED\|CLOSED`, `assigneeId`, `orderId?`, `slaDueAt`, `firstResponseAt`, `awaitingStaff`, `csat`), `TicketMessage` (sanitized HTML, `isInternal`, `attachments [{url,name}]`), `CannedReply`, `Dispute` (`DSP-2200…`, **order-পিছু একটাই**, `reason`, `status OPEN\|UNDER_REVIEW\|ESCALATED\|RESOLVED`, `resolution REFUND\|PARTIAL_REFUND\|DISMISS`, `refundId`), `DisputeMessage` (`toRole`, `isInternal`), `DisputeEvidence`, `DisputeEvent` (timeline) |
| Settings | নতুন গ্রুপ `support`: `ticketSlaHours {LOW 72, MEDIUM 48, HIGH 24, URGENT 4}`, `disputeSlaHours 72`, `disputeWindowDays 14` (`PATCH /admin/settings/support`) |
| Ticket (C/P) | `POST /tickets` (category role-ভেদে, নিজের order ছাড়া `404`, attachment শুধু আমাদের Cloudinary URL) · `POST /tickets/attachments` (multipart `file`) · `GET /me/tickets` (+`counts`) · `GET /tickets/:id` (uuid বা `TCK-…`; internal note/assignee/SLA দেখানো হয় না; staff-এর নাম "ServiceHub Support") · `POST /tickets/:id/messages` (RESOLVED-এ লিখলে আবার OPEN; CLOSED-এ `409`) · `POST /tickets/:id/close {csat?}` |
| Ticket (Admin, `Support`) | `GET /admin/tickets` (status/priority/category/requesterRole/assignee=me\|unassigned\|id/search/`overdue`/sort=newest\|oldest\|priority\|sla, `meta.counts{all,OPEN…,overdue,unassigned,mine}`) · `GET /:id` · `PATCH …/assign\|status\|priority` · `POST …/reply {body, internal?, status?}` — প্রথম public reply SLA ঘড়ি থামায়, ticket নিজের নামে নেয়, `IN_REVIEW` করে, requester-কে notify+email করে; internal note কাউকে জানায় না · canned replies `GET/POST/PATCH/DELETE /admin/canned-replies` (delete-এ `Support → delete`) · RESOLVED ৭ দিন পর `CLOSED` (ঘণ্টায় job) |
| Dispute (C/P) | `POST /orders/:id/dispute {reason, description}` — order-এর customer বা provider; `PENDING` order ও শুরু-না-হওয়া booking `409`; `support.disputeWindowDays` পরে `409`; দ্বিতীয়টা `409` · `GET /me/disputes` · `GET /disputes/:id` · `POST …/messages` · `POST …/evidence` (multipart, ≤১০টা, Cloudinary না থাকলে `503`)। এক thread-এ দুই পক্ষ; admin বার্তা এক পক্ষকে বা দুই পক্ষকে; internal note কেউ দেখে না; RESOLVED-এ `409` |
| Dispute (Admin, `Disputes`) | `GET /admin/disputes` (+`counts`, `overdue`) · `GET /:id` (refund, internal note, timeline) · `PATCH …/assign\|priority` · `POST …/messages {to?, internal?}` · `POST …/escalate {note}` · `POST …/resolve {resolution, amount?, note}` — **`approve` permission লাগে** (Support role পারে না; Admin/Super Admin পারে) |
| Refund | `REFUND`/`PARTIAL_REFUND` → Phase 7 `refundService.request` (admin হিসেবে) + `approve` (gateway + ledger) **আগে**, তারপর dispute `RESOLVED`। Gateway ফেল করলে dispute খোলা থাকে (`502`), refund queue-তে থাকে, `refundId` মনে থাকে, আবার resolve করলে **ওই একই refund** retry হয় (দ্বিতীয় refund না)। অনলাইনে পেইড না হলে refund resolution `409` |
| Notification | ticket created/reply/assigned/resolved, dispute opened/message/resolved — সব `notify()` দিয়ে (Phase 9); প্রতিটি admin কাজ audit-এ |
| Test | `tests/phase10.support.test.ts` (৬টা) — ticket lifecycle, IDOR, filter/sort/SLA/overdue, canned replies, auto-close, dispute নিয়ম, audience-ভিত্তিক বার্তা, evidence, escalate, partial/full refund + ledger balanced, retry-safe refund |

Migration: `20261127100000_phase10_support`।
**ফ্রন্টএন্ড সুইচ:** ওয়েবসাইট `.env` → `NEXT_PUBLIC_USE_BACKEND_SUPPORT=true` (customer ও provider Help & Support: ticket list/new/thread + attachment, "My disputes", dispute পেজ, order পেজে "Report a problem"); dashboard `.env.local` → `NEXT_PUBLIC_ADMIN_BACKEND_SUPPORT=true` (Support inbox/detail, Disputes list/detail + resolve)।


## Phase 11 — Subscription ও plan limit

| বিষয় | যা আছে |
|---|---|
| Model | `Plan` (`key`, `monthlyPrice/yearlyPrice`, `commissionDiscount` (percentage point), `maxServices`, `maxStaff`, `features`, `trialDays`, `isActive`, `isPopular`, `isDefault`) — migration-এ **Free / Pro / Business** seed করা; `Subscription` (`SUB-901…`, provider-পিছু **একটাই**, `TRIALING\|ACTIVE\|EXPIRED\|CANCELLED`, `interval`, `currentPeriodStart/End`, `cancelAtPeriodEnd`, `pendingPlanId` (renewal-এ downgrade), `trialUsed`), `SubscriptionInvoice` (`INV-30001…`, plan/দামের snapshot, `credit`, `PAID\|PENDING\|FAILED\|VOID`) |
| কোন plan চলছে | `ACTIVE` (period শেষ + grace `SUBSCRIPTION_GRACE_DAYS`=৩ দিন পর্যন্ত) বা `TRIALING` subscription-এর plan; নইলে **default (Free) plan** — row লাগে না। `getEffectivePlan(providerId)` |
| Limit | `assertWithinPlan(providerId, "services"\|"staff")` — service তৈরি (`createService`) ও staff যোগ (`createStaff`)-এর **আগে** ডাকা হয় → `403 "Your Free plan allows up to 3 services. Upgrade your plan…"`। Plan নামলে আগের item থাকে (grandfather), শুধু নতুন যোগ বন্ধ |
| Commission | `resolveCommission` এখন provider-এর plan-এর `commissionDiscount` বাদ দেয় (min 0); provider-এর নামে আলাদা rule থাকলে তার ওপর **stack হয় না** (`planDiscount` ফেরত আসে) |
| Provider API | `GET /plans` (public) · `GET /provider/subscription` (plan, usage/limit, subscription, pendingInvoice, `trialAvailable`, শেষ ৫ invoice) · `POST /provider/subscription {planId, interval}` · `POST …/cancel {reason?}` · `POST …/resume` · `GET …/invoices` · `DELETE …/invoices/:id` (নিজের PENDING invoice বাতিল) |
| Subscribe নিয়ম | প্রথম paid plan-এ `trialDays` (১৪) **ফ্রি ট্রায়াল, জীবনে একবার**; ট্রায়ালের সময় subscribe = ট্রায়াল paid-এ রূপান্তর। **Upgrade** সঙ্গে সঙ্গে, আগের period-এর অব্যবহৃত সময়ের **credit** বাদ দিয়ে charge; **Downgrade** renewal-এ (`pendingPlan`) — usage নতুন plan-এ না ধরলে `409`; Free বেছে নেওয়া = period শেষে cancel; ট্রায়াল cancel = সঙ্গে সঙ্গে, charge নেই |
| Billing mode | `SUBSCRIPTION_BILLING`: **`sandbox`** (dev/test: charge সঙ্গে সঙ্গে সফল; production-এ **নিষিদ্ধ**) বা **`manual`** (production ডিফল্ট: invoice `PENDING`, admin টাকা পেয়ে `mark-paid` করলে plan চালু)। আসল recurring gateway লাগলে `billing.ts`-এর `BillingProvider` implement করে `setBilling()` |
| Maintenance job | ঘণ্টায় (`subscription.jobs.ts`): period শেষ + cancel → `CANCELLED`; ট্রায়াল শেষ → charge (সফল → `ACTIVE`, নইলে `EXPIRED`); active → renewal (pending downgrade প্রযোজ্য হলে সেটা) ও নতুন invoice; manual-এ অপরিশোধিত invoice grace-এর পর → `EXPIRED`; ট্রায়াল শেষের ৩ দিন আগে **একবার** reminder। বারবার চালালেও নিরাপদ |
| Admin (module `Payments`) | `GET/POST/PATCH /admin/plans` (default plan বন্ধ/দামি/নামহীন করা যায় না; পরিবর্তনে `isDefault` একটাই) · `GET /admin/subscriptions` (filter + `meta.stats{mrr, active, trialing, churnRate}` + ৬ মাসের `trend`) · `PATCH /admin/subscriptions/:id` (plan বদল, কারণ বাধ্যতামূলক) · `POST …/cancel` · `POST …/reactivate` (`approve`) · `GET /admin/subscription-invoices` · `POST …/mark-paid {reference}` / `…/void {reason}` (`approve`) — সবই audit-এ |
| Notification | trial শুরু/শেষ হচ্ছে, activated/upgraded/renewed/expired/ended, invoice pending (admin-কেও), paid, admin-এর বদল — সব `notify()` |
| Seed | `db:seed` demo provider-দের Pro/Business subscription দেয় (যাতে Free-এর ৩ service/১ staff-এ আটকে না যায়); idempotent |
| Test | `tests/phase11.subscriptions.test.ts` (১০টা) — plan CRUD/নিয়ম, পূর্ণ lifecycle (trial→paid→upgrade+credit→downgrade→cancel), usage-না-ধরলে downgrade `409`, renewal/expiry job, trial reminder, limit enforcement (403), commission discount, manual billing (pending→paid/void/stale/grace), admin stats ও override, env |

Migration: `20261127110000_phase11_subscriptions` (Free/Pro/Business seed সহ)।
**ফ্রন্টএন্ড সুইচ:** ওয়েবসাইট `.env` → `NEXT_PUBLIC_USE_BACKEND_SUBSCRIPTIONS=true` (provider **Plan & Billing** পেজ `/provider/p_billing` + sidebar entry); dashboard `.env.local` → `NEXT_PUBLIC_ADMIN_BACKEND_SUBSCRIPTIONS=true` (Subscriptions: plan CRUD, subscription তালিকা, invoice-এ "Mark as paid", revenue chart)।


## Phase 12 — Customer list, CRM, Analytics ও Report

| বিষয় | যা আছে |
|---|---|
| Model | `ServiceView` (service, দর্শক-hash, **দিন** — `@@unique(serviceId, viewerKey, viewDate)` → দিনে একজন দর্শক একবার), `CustomerNote` (plain ≤২০০০), `FollowUp` (`OPEN\|DONE`, `dueAt`, note ≤৫০০), `CustomerTag`। **Segment সংরক্ষণ হয় না — SQL-এ হিসাব হয়।** নতুন index: `Order(providerId, createdAt)`, `Order(createdAt)` |
| Settings | নতুন গ্রুপ `crm`: `vipSpend 180`, `newDays 60`, `atRiskDays 30`, `lapsedDays 90` (`lapsedDays > atRiskDays` বাধ্যতামূলক) — `PATCH /admin/settings/crm` |
| Segment নিয়ম | cancelled বাদে booking-ই "order"; খরচ = COMPLETED order-এর `total`। অগ্রাধিকার: **LAPSED** (শেষ order `lapsedDays`-এর আগে) > **AT_RISK** > **VIP** (খরচ ≥ `vipSpend`) > **NEW** (একটাই order, `newDays`-এর মধ্যে) > **REGULAR**। শুধু cancelled booking আছে এমন লোক customer না |
| Provider API | `GET /provider/customers` (`search`, `segment`, `tag`, `sort=recent\|oldest\|value\|orders\|name`, page; `meta.counts` প্রতি segment + `meta.totals`) · `GET /provider/customers/:id` (order-তালিকা, notes, follow-ups, tags) · `GET /provider/crm/segments` (গণনা + নিয়মের লেখা) · `GET/POST /provider/crm/:customerId/notes` · `DELETE /provider/crm/notes/:id` · `GET/POST /provider/crm/:customerId/follow-ups` · `GET /provider/crm/follow-ups` (সব open, সবচেয়ে আগে due আগে, `overdue` সংখ্যা) · `PATCH/DELETE /provider/crm/follow-ups/:id` · `PUT /provider/crm/:customerId/tags` (পুরো সেট বদলায়, lower-case, ≤১২)। **নিজের customer ছাড়া সব `404`; note/tag/follow-up অন্য provider কখনো দেখে না** |
| Analytics | `GET /provider/analytics?range=7d\|30d\|90d\|12m`: KPI (views, inquiries = শুরু-হওয়া chat, bookings, completed, revenue, conversion, repeat%, AOV + আগের সমান সময়ের সাথে delta), `trend` (দিন/সপ্তাহ/মাস bucket, প্ল্যাটফর্ম timezone-এ), funnel, weekday (শনি আগে), hour, top services (views/bookings/conversion/revenue), geography (address-এর area/city)। সবই **aggregate SQL**, ৬০ সেকেন্ড cache |
| Service view | `GET /services/:id` (public) → `trackServiceView`: দিনে এক দর্শক এক service-এ একবার; **owner, admin, bot/curl গোনা হয় না**; কাঁচা IP/user id রাখা হয় না (salted SHA-256) |
| Admin Overview | `GET /admin/overview?range=` (যেকোনো admin): orders, GMV, platform revenue (commission+fee), AOV, নতুন customer/provider (delta সহ), active provider, completion rate, rating, trend, top provider/category, **needsAttention** (verification, service approval, category request, ticket/dispute (+SLA পেরোনো), refund, payout, review, subscription invoice — প্রতিটির লিংক)। **Payments permission না থাকলে টাকার অঙ্ক `null`, আর শুধু নিজের module-এর queue দেখায়** |
| Admin Reports | `GET /admin/reports/:type?range=&format=csv` (`Reports → view`): `revenue`, `orders`, `providers`, `categories`, `funnel` → `{columns, rows, summary}`; CSV-তে formula-injection আটকানো (`=`/`+`/`-`/`@` আগে `'`) |
| Cache | `analytics/cache.ts`: ৬০–১২০ সেকেন্ড in-process cache + একই query একসাথে এলে একবার চলে; test-এ বন্ধ। একাধিক instance-এ প্রতিটির নিজের cache (সংখ্যা ১–২ মিনিট পুরনো হলে সমস্যা নেই) |
| Test | `tests/phase12.crm.test.ts` (৭টা) — সব segment ও settings বদলালে সরে যাওয়া, filter/sort/search/paging (LIKE-escape), IDOR, note/follow-up/tag-এর গোপনীয়তা, view-গণনার নিয়ম, analytics-এর প্রতিটি অঙ্ক হাতে-গোনা সংখ্যার সাথে মেলানো, admin overview/report DB-র সাথে মেলানো, permission, CSV injection |

Migration: `20261127120000_phase12_crm_analytics`।
**ফ্রন্টএন্ড সুইচ:** ওয়েবসাইট `.env` → `NEXT_PUBLIC_USE_BACKEND_ANALYTICS=true` (provider **Customers, CRM (segment কার্ড, follow-up তালিকা, customer sheet: tag/follow-up/note), Analytics**); dashboard `.env.local` → `NEXT_PUBLIC_ADMIN_BACKEND_ANALYTICS=true` (**Overview** ও **Reports** — টেবিল, chart, CSV download)।


## Phase 13 — Hardening ও Deployment

**নিরাপত্তা review-এর ফল** (তীব্রতা অনুযায়ী; সবগুলো ঠিক করা হয়েছে ও test আছে — `tests/phase13.hardening.test.ts`, `tests/routeAudit.test.ts`):

| # | তীব্রতা | সমস্যা | ঠিক করা |
|---|---|---|---|
| 1 | **HIGH** | **Privilege escalation:** `Staff → create/edit` আছে এমন যেকোনো admin নিজের চেয়ে বেশি ক্ষমতার role (এমনকি Super Admin) কাউকে দিতে, বা নতুন শক্তিশালী role বানাতে পারত | `admin_roles/grant.ts → assertCanGrant`: কেউ নিজের permission-এর **উপসেটের** বেশি দিতে পারে না (শুধু Super Admin পারে); নিজের চেয়ে শক্তিশালী admin-কে বদলানো/নিষ্ক্রিয়/মোছা/re-invite-ও নিষিদ্ধ |
| 2 | **HIGH** | **তথ্য ফাঁস:** legacy `GET /provider` ও `/provider/:id` (যেকোনো লগইন-করা user) সব provider-এর **e-mail**, **internal `adminNote`**, অযাচাইকৃত ব্যবসা ও draft service ফেরত দিত | শুধু public তথ্য (verified ব্যবসা, published service, e-mail/internal ছাড়া), `take: 100` |
| 3 | **HIGH** | **Password reset / staff invite e-mail যেত না** (শুধু dev-এ log) — production-এ কেউ পাসওয়ার্ড reset বা invite গ্রহণ করতে পারত না | Outbox দিয়ে e-mail (`reset-password` লিংক, invite লিংক + admin URL); অজানা e-mail-এ কিছু queue হয় না, উত্তর হুবহু এক |
| 4 | MEDIUM | legacy `GET/PATCH /b_profile/me` মালিককে **internal admin note** দেখাত; `description` sanitize হতো না | `omit` + `sanitizeHtml` |
| 5 | MEDIUM | JWT-তে algorithm pin ছিল না; secret বদলালে সবাই sign-out | `utils/jwt.ts`: `HS256` pin, `JWT_*_SECRET_PREVIOUS` দিয়ে rotation (expired token expired-ই থাকে) |
| 6 | MEDIUM | বড় (>১MB) JSON body-তে `500` | `413` (ও body-parser-এর অন্য client-ভুল `4xx`) |
| 7 | LOW | পুরো API-তে flood guard নেই (শুধু `/auth`) | `API_RATE_LIMIT_MAX` (ডিফল্ট ৬০০/মিনিট/IP; health ও SSE বাদ) |
| 8 | LOW | ticket/dispute thread-এ unbounded query | `take: 1000` |

**স্বয়ংক্রিয় route audit** (`src/docs/registry.ts`): প্রতিটি route রেকর্ড হয়; test প্রমাণ করে — (ক) authentication ছাড়া route শুধু পর্যালোচিত PUBLIC তালিকায় (নতুন public route যোগ করলে test ফেল করে), (খ) প্রতিটি guarded route token ছাড়া/ভুয়া token-এ `401`, (গ) role-সীমিত route ভুল role-কে `403` দেয় — **body validate করার আগেই**, (ঘ) `/admin/**` সবই role/permission-guarded, `/provider/**` customer-কে ঢুকতে দেয় না। (≈২৮৪টি endpoint)

**Observability:** structured log + `requestId` (আগে থেকেই), `/health/live` ও `/health/ready` (আগে থেকেই), নতুন: optional **Sentry** (`SENTRY_DSN`, PII ছাড়া, `requestId` ট্যাগ)।
**Performance:** সব list-এ pagination ক্যাপ ১০০ (আগে থেকে); N+1 review — `.map(async …)`/loop-এ query নেই; নতুন index (Phase 12) ও aggregate SQL; Neon-এর জন্য `MIGRATE_DATABASE_URL` (direct) ও pooled `DATABASE_URL`।
**Docs:** `GET /api/v1/docs` (Swagger UI) + `/openapi.json` — route ও zod schema থেকে **স্বয়ংক্রিয়** (production-এ ডিফল্ট বন্ধ); `npm run docs:generate` → `docs/openapi.json` + `docs/servicehub.postman_collection.json` (CI চেক করে আপ-টু-ডেট কি না)।
**CI/CD:** `../.github/workflows/backend-ci.yml` (typecheck, খালি DB-তে সব migration, সব test, docs-আপ-টু-ডেট, `npm audit`, হাতে-চালানো `migrate-staging`), `frontends-ci.yml` (দুই frontend-এর typecheck/lint/build); `Dockerfile` (multi-stage, non-root, HEALTHCHECK)।
**Playbook:** [`docs/OPERATIONS.md`](docs/OPERATIONS.md) — deploy ধাপ, migration নিয়ম, Neon backup/PITR/restore, secret rotation, scale-এর সীমা (SSE → Redis), incident চেকলিস্ট। `.env.example` এখন সম্পূর্ণ (প্রতিটি variable-এর ব্যাখ্যা সহ)।

## দ্রুত শুরু

আগে PostgreSQL চালু করে নিজের development database তৈরি করো। বিস্তারিত ধাপ guide-এ আছে। Repository clone করার পরে `backend/` থেকে:

```sh
npm ci
```

প্রথমবার `.env.example` কপি করে `.env` তৈরি করো; আগে থেকেই `.env` থাকলে overwrite করবে না:

```sh
cp .env.example .env
```

`.env`-এ নিজের database URL বসাও:

```dotenv
NODE_ENV=development
PORT=5000
DATABASE_URL="postgresql://USER:PASSWORD@localhost:5432/DATABASE?schema=public"
```

তারপর:

```sh
npm run db:generate
npm run dev
```

Connection যাচাই:

```sh
curl -i http://localhost:5000/api/v1/health/ready
```

`200` ও `database: "up"` মানে database query সফল। Empty template চালাতে application table দরকার নেই; model যোগ করার পরে migration চালাবে।

## Folder structure

```text
backend/
├── docs/                   # বিস্তারিত ব্যবহার নির্দেশিকা
├── prisma/
│   ├── schema.prisma       # Generator ও PostgreSQL datasource
│   ├── models/             # নিজের database models যোগ করবে
│   └── migrations/         # নতুন project-এর migration history
├── src/
│   ├── config/             # Environment, Prisma, Cloudinary
│   ├── errors/             # AppError
│   ├── health/             # Liveness ও database readiness
│   ├── middlewares/        # Validation, upload, errors, 404
│   ├── modules/            # নিজের business features; এখন খালি
│   ├── routes/             # Feature routers নিবন্ধন
│   ├── utils/              # Reusable helpers
│   ├── generated/prisma/   # db:generate তৈরি করে; Git-এ নেই
│   ├── app.ts              # Express application
│   └── server.ts           # Server lifecycle ও shutdown
├── tests/                  # Shared utility tests
├── .env.example            # Environment template
├── prisma7.config.ts       # Prisma CLI configuration
└── package.json            # Dependencies ও commands
```

## কী কী reuse করা যাবে

| অংশ | কাজ |
| --- | --- |
| Environment validation | Database URL, port, environment ও Cloudinary settings যাচাই |
| Prisma connection | Shared PostgreSQL client |
| `sendResponse` | Consistent JSON response |
| `AppError`, error middleware | HTTP errors ও পরিচিত Prisma/Multer errors handle |
| `catchAsync` | Async controller error middleware-এ পাঠায় |
| `validateRequest` | নিজের validator route-এ ব্যবহার |
| Pagination, sorting, filters | List endpoint-এর query parsing ও validation |
| Upload middleware | Multipart image গ্রহণ, size/count limits |
| Image helpers | Cloudinary upload, delete ও failed batch cleanup |
| Logger | JSON logs |
| Health checks | Server ও database availability |
| Graceful shutdown | HTTP server বন্ধ ও database disconnect |

প্রতিটির usage example ও সীমাবদ্ধতা [বিস্তারিত guide-এ](docs/backend-guide.bn.md) দেওয়া আছে।

## Commands

সব command `backend/` থেকে চালাবে।

| Command | কাজ |
| --- | --- |
| `npm ci` | Lockfile অনুযায়ী dependencies install |
| `npm run db:validate` | Prisma schema/config validate; live connection test নয় |
| `npm run db:generate` | Schema থেকে TypeScript Prisma client তৈরি; table তৈরি করে না |
| `npm run db:migrate -- --name <name>` | Development migration তৈরি ও database-এ apply |
| `npm run db:deploy` | Committed pending migrations deployment database-এ apply |
| `npm run dev` | Development server ও reload |
| `npm run typecheck` | TypeScript check; আগে client generate থাকতে হবে |
| `npm test` | Shared query-filter tests; database connection লাগে না |
| `npm run build` | Client generate ও TypeScript compile করে `dist/` তৈরি |
| `npm start` | Compiled server চালায়; আগে build করতে হবে |

## Available endpoints

| Endpoint | কাজ |
| --- | --- |
| `GET /` | Server message |
| `GET /api/v1/health/live` | HTTP server response দিতে পারছে কিনা |
| `GET /api/v1/health/ready` | Database query; সফল হলে `200`, unavailable হলে `503` |

## নতুন feature ও deployment

নিজের feature রাখবে `src/modules/<feature>/`-এ, model রাখবে `prisma/models/`-এ এবং router যুক্ত করবে `src/routes/index.ts`-এ। [পূর্ণ উদাহরণ দেখো](docs/backend-guide.bn.md#নতুন-feature-যোগ-করা)।

Authentication, authorization, CORS configuration, rate limiting, security headers এবং business features এখনো অন্তর্ভুক্ত নেই। Upload helpers আছে, upload endpoint তৈরি করা হয়নি। Project অনুযায়ী এসব যোগ করবে।

পুরোনো Customer/Hotel/Room/Booking sample models ও sample migration সরানো হয়েছে। এতে আগে ব্যবহৃত database-এর tables মুছে যায়নি; নতুন project-এর জন্য আলাদা database ব্যবহার করো।
