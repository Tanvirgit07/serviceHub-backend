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
