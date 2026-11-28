/**
 * Loaded before every test file (`node --import ./tests/setup.ts`).
 * Guarantees tests NEVER touch the real development / production database:
 *  - DATABASE_URL is replaced with TEST_DATABASE_URL (or a dummy URL when none is set)
 *  - JWT secrets and CORS origins get fixed test values
 */
process.env.NODE_ENV = "test";
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgresql://test:test@127.0.0.1:5432/servicehub_test";
process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
process.env.CORS_ORIGINS = "http://localhost:3000,http://localhost:3001";
process.env.SEED_ADMIN_PASSWORD ??= "Admin@12345";
// Tests must never reach real third-party services, whatever is in the developer's .env:
// uploads answer 503 (no Cloudinary), e-mail stays queued (no SMTP).
for (const key of ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET", "SMTP_HOST", "SMTP_USER", "SMTP_PASS", "MAIL_FROM"]) process.env[key] = ""; // empty (not deleted): dotenv would refill a missing key from .env
// Payments: always the fake gateway — a developer .env with PAYMENT_GATEWAY=stripe must never make the suite call Stripe.
process.env.PAYMENT_GATEWAY = "sandbox";
for (const key of ["PAYMENT_GATEWAYS", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "SSLCOMMERZ_STORE_ID", "SSLCOMMERZ_STORE_PASSWORD"]) process.env[key] = "";
