import "dotenv/config";
import { createHash } from "node:crypto";

export const parseEnv = (source: NodeJS.ProcessEnv) => {
  const databaseUrl = source.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  try {
    const url = new URL(databaseUrl);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname)
      throw new Error();
  } catch {
    throw new Error("DATABASE_URL must be a valid PostgreSQL URL");
  }

  const portText = source.PORT ?? "5000";
  const port = Number(portText);
  if (
    !/^\d+$/.test(portText) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  const nodeEnv = source.NODE_ENV ?? "development";
  if (!["development", "test", "production"].includes(nodeEnv)) {
    throw new Error("NODE_ENV must be development, test or production");
  }

  const cloud = {
    cloudName: source.CLOUDINARY_CLOUD_NAME?.trim(),
    apiKey: source.CLOUDINARY_API_KEY?.trim(),
    apiSecret: source.CLOUDINARY_API_SECRET?.trim(),
  };
  const configured = Object.values(cloud).filter(Boolean).length;
  if (configured !== 0 && configured !== 3) {
    throw new Error(
      "Set all three CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET variables, or omit all three",
    );
  }

  // JWT secrets — no insecure fallback; app fails fast with a clear error
  const accessSecret = source.JWT_ACCESS_SECRET?.trim();
  if (!accessSecret) throw new Error("JWT_ACCESS_SECRET is required");

  const accessExpiresIn = source.JWT_ACCESS_EXPIRES_IN?.trim() || "1d";

  const refreshSecret = source.JWT_REFRESH_SECRET?.trim();
  if (!refreshSecret) throw new Error("JWT_REFRESH_SECRET is required");

  const refreshExpiresIn = source.JWT_REFRESH_EXPIRES_IN?.trim() || "1d";

  const jwt = {
    accessSecret,
    accessExpiresIn,
    refreshSecret,
    refreshExpiresIn,
  };

  // CORS — comma-separated whitelist (website :3000 + admin dashboard :3001 by default).
  // CORS_ORIGIN (single value) is still read for backward compatibility.
  const corsOrigins = (source.CORS_ORIGINS ?? source.CORS_ORIGIN ?? "http://localhost:3000,http://localhost:3001")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (corsOrigins.length === 0) throw new Error("CORS_ORIGINS must contain at least one origin");
  if (nodeEnv === "production" && corsOrigins.includes("*")) {
    throw new Error("CORS_ORIGINS must not contain * in production");
  }

  // Public URL of the website (used in emails / password-reset links later)
  const appUrl = (source.APP_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");

  // Rate limiting for /auth (per IP)
  const toPositiveInt = (value: string | undefined, fallback: number, name: string) => {
    if (value === undefined || value.trim() === "") return fallback;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
    return n;
  };
  const rateLimit = {
    windowMs: toPositiveInt(source.AUTH_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000, "AUTH_RATE_LIMIT_WINDOW_MS"),
    authMax: toPositiveInt(source.AUTH_RATE_LIMIT_MAX, 30, "AUTH_RATE_LIMIT_MAX"),
  };

  // Set TRUST_PROXY=1 when the API runs behind a reverse proxy / load balancer
  const trustProxyText = source.TRUST_PROXY?.trim();
  const trustProxy = trustProxyText ? Number(trustProxyText) : 0;
  if (!Number.isInteger(trustProxy) || trustProxy < 0) throw new Error("TRUST_PROXY must be 0 or a positive integer");

  // Payments (Phase 7). Dev/test fall back to fixed keys so the suite and local demos work without setup; production must set real ones.
  const gateway = (source.PAYMENT_GATEWAY?.trim().toLowerCase() || "sandbox");
  if (gateway !== "sandbox") throw new Error('PAYMENT_GATEWAY must be "sandbox" (no other gateway adapter is installed yet — see README "Plugging in a real gateway")');
  const webhookSecret = source.PAYMENT_WEBHOOK_SECRET?.trim() || (nodeEnv === "production" ? "" : "dev-only-payment-webhook-secret");
  if (!webhookSecret) throw new Error("PAYMENT_WEBHOOK_SECRET is required in production");
  if (nodeEnv === "production" && webhookSecret.length < 32) throw new Error("PAYMENT_WEBHOOK_SECRET must be at least 32 characters");
  const keyText = source.PAYOUT_ENCRYPTION_KEY?.trim();
  if (!keyText && nodeEnv === "production") throw new Error("PAYOUT_ENCRYPTION_KEY is required in production (32 random bytes as 64 hex characters or base64)");
  let payoutKey: Buffer;
  if (keyText) {
    payoutKey = /^[0-9a-f]{64}$/i.test(keyText) ? Buffer.from(keyText, "hex") : Buffer.from(keyText, "base64");
    if (payoutKey.length !== 32) throw new Error("PAYOUT_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64)");
  } else payoutKey = createHash("sha256").update("servicehub-dev-only-payout-key").digest();
  const payments = { gateway, webhookSecret, webhookToleranceSeconds: toPositiveInt(source.PAYMENT_WEBHOOK_TOLERANCE_SECONDS, 300, "PAYMENT_WEBHOOK_TOLERANCE_SECONDS"), payoutEncryptionKey: payoutKey };

  return {
    port,
    nodeEnv,
    databaseUrl,
    cloudinary: cloud,
    corsOrigins,
    appUrl,
    rateLimit,
    trustProxy,
    jwt,
    payments,
  };
};

export const env = parseEnv(process.env);
