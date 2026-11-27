# ServiceHub — Operations playbook

এই ফাইল যিনি সার্ভার চালান তাঁর জন্য: deploy, migration, backup, secret বদল, ঘটনা (incident) সামলানো।

## ১. Environment (production)
`.env.example` এ প্রতিটি variable-এর ব্যাখ্যা আছে। **production-এ বাধ্যতামূলক:** `DATABASE_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` (দুটো আলাদা, ৩২+ অক্ষর, `openssl rand -hex 32`), `CORS_ORIGINS` (শুধু আপনার domain, `*` নয়), `PAYMENT_WEBHOOK_SECRET` (৩২+), `PAYOUT_ENCRYPTION_KEY` (`openssl rand -hex 32`), `SEED_ADMIN_PASSWORD` (seed চালালে), `TRUST_PROXY=1` (reverse proxy-র পেছনে)। **অবশ্যই ঠিক করুন:** `APP_URL`, `ADMIN_URL`, `MAIL_FROM` + `SMTP_*`, Cloudinary তিনটা key।
App চালু হওয়ার সময় ভুল/অসম্পূর্ণ config হলে নিজেই বন্ধ হয়ে পরিষ্কার error দেয় (ভুল config নিয়ে চুপচাপ চলে না)।

## ২. Deploy (প্রতিবার)
1. CI সবুজ কি না দেখুন (`.github/workflows/backend-ci.yml`: typecheck → খালি DB-তে সব migration → সব test → docs আপ-টু-ডেট → `npm audit`)।
2. **Backup নিন** (নিচে §৪) — যেকোনো schema পরিবর্তনের আগে।
3. Migration চালান (আলাদা ধাপ, app চালুর আগে): `npx prisma migrate deploy --config prisma7.config.ts` — Neon হলে `MIGRATE_DATABASE_URL` = **direct** (pooler ছাড়া) connection string।
4. নতুন image/code চালু করুন (`docker build -t servicehub-api .` → run)। `GET /api/v1/health/ready` `200` না দেওয়া পর্যন্ত traffic দেবেন না (Dockerfile-এ HEALTHCHECK আছে)।
5. দ্রুত smoke test: sign in, একটা service খোলা, একটা order, `/health/ready`।

**Migration নিয়ম:** শুধু **এগিয়ে** যায় (forward-only)। প্রতিটি migration নিজে সম্পূর্ণ ও পুনঃচালনযোগ্য; চালানো migration-এর ফাইল **কখনো সম্পাদনা করবেন না** (checksum মেলে না) — ভুল হলে নতুন migration লিখুন। কলাম মোছা/নাম বদলের জন্য দুই ধাপ: (ক) নতুন কলাম যোগ + code দুটোই পড়ে/লেখে, deploy; (খ) পরের release-এ পুরনোটা মুছুন। Rollback = আগের backup থেকে restore (§৪) + আগের image।

## ৩. Seed
`npm run db:seed` — admin, demo data, default plan/setting। production-এ demo provider/customer চান না? `SEED_*` দিয়ে শুধু admin তৈরি করে বাকি demo মুছে ফেলুন, অথবা seed না চালিয়ে প্রথম super admin ডেটাবেসে হাতে তৈরি করুন। ডিফল্ট `Admin@12345` পাসওয়ার্ড production-এ কাজ করে না (`SEED_ADMIN_PASSWORD` বাধ্যতামূলক)।

## ৪. Backup ও restore
- **Neon:** Console → Project → Backups/Branches। Point-in-time restore (PITR) আছে (plan অনুযায়ী ৭–৩০ দিন): "Restore" → একটা সময় বাছুন → নতুন branch হিসেবে তৈরি → দেখে নিয়ে `DATABASE_URL` সেদিকে ঘোরান। বড় migration-এর আগে **manual branch** বানান (এক ক্লিক, সেকেন্ডে, সস্তা)।
- **অন্য Postgres:** `pg_dump --format=custom --no-owner "$DATABASE_URL" > servicehub-$(date +%F).dump`; restore: `pg_restore --clean --if-exists --no-owner -d "$TARGET_URL" file.dump`। প্রতিদিন + প্রতি deploy-এর আগে, ৩০ দিন রাখুন, অন্য জায়গায় কপি রাখুন।
- **ছবি/ডকুমেন্ট** Cloudinary-তে — DB backup-এ নেই। Cloudinary-র নিজস্ব backup চালু করুন (Settings → Backup) বা পর্যায়ক্রমে export করুন।
- প্রতি ত্রৈমাসিকে একবার **restore অনুশীলন করুন** (একটা খালি DB-তে ফিরিয়ে `npm test`-এর মতো একটা smoke চালান)। যে backup কখনো restore করে দেখা হয়নি, সেটা backup না।

## ৫. Secret বদল (rotation)
- **JWT:** নতুন secret `JWT_ACCESS_SECRET`-এ, পুরনোটা `JWT_ACCESS_SECRET_PREVIOUS`-এ (refresh-এর জন্য `…REFRESH…` একইভাবে) → deploy → এক token-আয়ু (ডিফল্ট ১ দিন; refresh-এর জন্য refresh-আয়ু) অপেক্ষা → `*_PREVIOUS` মুছে deploy। কেউ sign-out হয় না। **সন্দেহজনক ফাঁস হলে** `*_PREVIOUS` দেবেন না — সবাই sign-out হবে (এটাই চাই)।
- **`PAYOUT_ENCRYPTION_KEY`:** সরাসরি বদলালে সংরক্ষিত payout অ্যাকাউন্ট ডিক্রিপ্ট হবে না। বদলাতে হলে আগে সব payout method নতুন key-তে re-encrypt করার script লাগবে — তাই key হারাবেন না, নিরাপদ vault-এ রাখুন।
- **`PAYMENT_WEBHOOK_SECRET`:** gateway dashboard-এ ও server-এ একই সময়ে বদলান; সংক্ষিপ্ত সময়ে আসা webhook retry হবে।
- **DB পাসওয়ার্ড / SMTP / Cloudinary / Sentry:** provider-এ নতুন তৈরি করে `.env` বদলে restart; পুরনোটা বাতিল।

## ৬. Monitoring
- **Health:** `GET /api/v1/health/live` (process জীবিত), `/health/ready` (DB-সহ প্রস্তুত) — uptime monitor ও load balancer-এ দিন।
- **Log:** প্রতিটি request-এ এক লাইন JSON (`requestId, method, path, statusCode, durationMs`); body/header/query লগ হয় না। User-এর অভিযোগের `requestId` দিয়ে খুঁজুন।
- **Error tracking:** `SENTRY_DSN` দিলে ৫xx error `requestId` ট্যাগ সহ Sentry-তে যায় (PII ছাড়া)।
- **Alert-এর প্রস্তাব:** `/health/ready` ≠ 200 (১ মিনিট), ৫xx হার > ১%, `Outbox` টেবিলে `FAILED` বা ৩০ মিনিটের পুরনো `PENDING` বাড়ছে (মেইল যাচ্ছে না), `Refund`/`Payout` queue অনেকক্ষণ খোলা, DB storage ৮০%।
- **Admin Overview → "Needs attention"** প্রতিদিনের কাজের তালিকা।

## ৭. ছড়িয়ে চালানো (scale) — সীমা
- **Realtime (SSE) এখন একটা process-এর memory-তে।** একাধিক API instance চালালে একজনের notification অন্য instance-এর SSE connection পাবে না। তখন Redis pub/sub দিয়ে `RealtimeHub` (`src/modules/notifications/realtime.ts`) বদলান (interface তৈরি আছে, `setRealtimeHub()`)। ততদিন ১ instance, বা load balancer-এ sticky session।
- **Cache** (`analytics/cache.ts`) প্রতি instance-এ আলাদা — ঠিক আছে (১–২ মিনিটের পুরনো সংখ্যা)।
- **Background job** (outbox mail/SMS, order maintenance, subscription renewal, ticket auto-close) প্রতিটি instance চালায় — সব job **একাধিক process-এ নিরাপদ** (row আগে claim হয়/শর্তসাপেক্ষ update), তাই দুটো instance একই কাজ দুবার করে না।
- Neon-এ `DATABASE_URL` = **pooled** string; connection সংখ্যা instance × pool-এর বেশি হলে pooler লাগবেই।

## ৮. ঘটনা (incident) চেকলিস্ট
1. **কী হচ্ছে:** `/health/ready`, Sentry, সাম্প্রতিক deploy? — সম্ভব হলে আগের image-এ ফিরুন।
2. **নিরাপত্তা সন্দেহ (ফাঁস/অপব্যবহার):** (ক) `Settings → Maintenance` চালু (লেখা বন্ধ, পড়া চলে); (খ) JWT secret বদলে (`*_PREVIOUS` ছাড়া) সবাইকে sign-out; (গ) সন্দেহজনক account suspend (`Admin → Customers/Providers`); (ঘ) **Audit logs** (কে, কখন, কী বদলাল — before/after সহ) দেখে ক্ষতি মাপুন; (ঙ) ফাঁস-হওয়া key provider-এ বাতিল।
3. **টাকার গরমিল:** `GET /admin/ledger/integrity` (ledger সবসময় মিলতে হবে: debit = credit); গরমিল ধরা পড়লে নতুন লেনদেন বন্ধ রেখে engineer-কে ডাকুন — হাতে row বদলাবেন না।
4. **Mail যাচ্ছে না:** `Outbox` টেবিল (`status, lastError`); SMTP key ঠিক হলে PENDING নিজেই চলে যাবে; `FAILED` হলে `UPDATE "Outbox" SET status='PENDING', attempts=0, "nextAttemptAt"=now() WHERE status='FAILED'`।
5. ঘটনা শেষে: কী ঘটল, কীভাবে ধরা পড়ল, কী বদলালাম — লিখে রাখুন।

## ৯. API ডকুমেন্টেশন
- `GET /api/v1/docs` (Swagger UI) ও `/api/v1/openapi.json` — dev-এ চালু, production-এ বন্ধ (`ENABLE_API_DOCS=true` দিলে চালু)।
- `npm run docs:generate` → `docs/openapi.json` ও `docs/servicehub.postman_collection.json` নতুন করে লেখে (route/zod schema থেকে, তাই কোডের সাথে কখনো আলাদা হয় না)। CI চেক করে ফাইল আপ-টু-ডেট কি না।
- Postman: Import → `servicehub.postman_collection.json`; `baseUrl` ও `accessToken` variable দিন।
