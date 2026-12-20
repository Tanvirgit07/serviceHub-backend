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

  // Secret rotation: keep the OLD secrets here for one token lifetime so people stay signed in (see src/utils/jwt.ts).
  const jwt = {
    accessSecret,
    accessExpiresIn,
    refreshSecret,
    refreshExpiresIn,
    accessSecretPrevious: source.JWT_ACCESS_SECRET_PREVIOUS?.trim() || undefined,
    refreshSecretPrevious: source.JWT_REFRESH_SECRET_PREVIOUS?.trim() || undefined,
  };

  // CORS — comma-separated whitelist (website :3000 + admin dashboard :3001 by default).
  // CORS_ORIGIN (single value) is still read for backward compatibility.
  const corsOrigins = (
    source.CORS_ORIGINS ??
    source.CORS_ORIGIN ??
    "http://localhost:3000,http://localhost:3001,https://servicehub-backend-3e41.onrender.com"
  )
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (corsOrigins.length === 0) throw new Error("CORS_ORIGINS must contain at least one origin");
  if (nodeEnv === "production" && corsOrigins.includes("*")) {
    throw new Error("CORS_ORIGINS must not contain * in production");
  }

  // Public URL of the website (used in emails / password-reset links later)
  // Where the browser / payment gateways reach THIS API (used for return and IPN links). Locally the browser can use localhost; the IPN needs a public https URL (ngrok / your domain).
  const apiPublicUrl = (source.API_PUBLIC_URL?.trim() || `http://localhost:${port}`).replace(/\/+$/, "");
  // Base URL for SERVER-TO-SERVER notifications (SSLCOMMERZ IPN). Defaults to API_PUBLIC_URL; locally set it to the ngrok link while the browser keeps using localhost.
  // Only the origin counts: pasting a full endpoint ("…/api/v1/payments/…") must not produce a doubled path.
  const webhookText = source.WEBHOOK_PUBLIC_URL?.trim();
  let webhookPublicUrl = apiPublicUrl;
  if (webhookText) {
    try { webhookPublicUrl = new URL(webhookText).origin; } catch { throw new Error("WEBHOOK_PUBLIC_URL must be a full URL such as https://your-name.ngrok-free.app"); }
  }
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
    // one ceiling for the whole API per IP (a flood guard, not a quota): the default allows 600 requests per minute
    apiMax: toPositiveInt(source.API_RATE_LIMIT_MAX, 600, "API_RATE_LIMIT_MAX"),
    apiWindowMs: toPositiveInt(source.API_RATE_LIMIT_WINDOW_MS, 60 * 1000, "API_RATE_LIMIT_WINDOW_MS"),
  };

  // Set TRUST_PROXY=1 when the API runs behind a reverse proxy / load balancer
  const trustProxyText = source.TRUST_PROXY?.trim();
  const trustProxy = trustProxyText ? Number(trustProxyText) : 0;
  if (!Number.isInteger(trustProxy) || trustProxy < 0) throw new Error("TRUST_PROXY must be 0 or a positive integer");

  // Payments (Phase 7). Dev/test fall back to fixed keys so the suite and local demos work without setup; production must set real ones.
  // PAYMENT_GATEWAYS = comma list of the gateways that run side by side (the first is the default); PAYMENT_GATEWAY (one name) still works.
  const KNOWN_GATEWAYS = ["sandbox", "stripe", "sslcommerz"] as const;
  const gateways = [...new Set((source.PAYMENT_GATEWAYS?.trim() || source.PAYMENT_GATEWAY?.trim() || "sandbox").toLowerCase().split(",").map((g) => g.trim()).filter(Boolean))];
  const unknown = gateways.filter((g) => !(KNOWN_GATEWAYS as readonly string[]).includes(g));
  if (unknown.length || gateways.length === 0) throw new Error(`PAYMENT_GATEWAY(S) must be a list of: ${KNOWN_GATEWAYS.join(", ")}${unknown.length ? ` (got "${unknown.join(", ")}")` : ""}`);
  if (gateways.includes("sandbox") && gateways.length > 1) throw new Error('The fake "sandbox" gateway cannot be combined with real gateways');
  const gateway = gateways[0]!;
  // Stripe (card payments). sk_test_… keys = test mode (no real money). The webhook secret (whsec_…) comes from the Stripe Dashboard / `stripe listen`.
  const stripe = { secretKey: source.STRIPE_SECRET_KEY?.trim() || "", webhookSecret: source.STRIPE_WEBHOOK_SECRET?.trim() || "" };
  if (gateways.includes("stripe")) {
    if (!/^(sk|rk)_(test|live)_/.test(stripe.secretKey)) throw new Error("STRIPE_SECRET_KEY (sk_test_… or sk_live_…) is required when Stripe is enabled");
    if (!stripe.webhookSecret.startsWith("whsec_")) throw new Error("STRIPE_WEBHOOK_SECRET (whsec_…) is required when Stripe is enabled");
    if (nodeEnv === "production" && stripe.secretKey.includes("_test_")) throw new Error("A Stripe test key cannot be used in production");
  }
  // SSLCOMMERZ (Bangladesh: cards, mobile banking, Bangla QR). Sandbox until SSLCOMMERZ_MODE=live (live needs the live store credentials).
  const sslcommerz = { storeId: source.SSLCOMMERZ_STORE_ID?.trim() || "", storePassword: source.SSLCOMMERZ_STORE_PASSWORD?.trim() || "", live: source.SSLCOMMERZ_MODE?.trim().toLowerCase() === "live" };
  if (gateways.includes("sslcommerz")) {
    if (!sslcommerz.storeId || !sslcommerz.storePassword) throw new Error("SSLCOMMERZ_STORE_ID and SSLCOMMERZ_STORE_PASSWORD are required when SSLCOMMERZ is enabled");
    if (nodeEnv === "production" && !sslcommerz.live) throw new Error("SSLCOMMERZ_MODE=live is required in production (the sandbox cannot take real payments)");
  }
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
  const payments = { gateway, gateways, stripe, sslcommerz, webhookSecret, webhookToleranceSeconds: toPositiveInt(source.PAYMENT_WEBHOOK_TOLERANCE_SECONDS, 300, "PAYMENT_WEBHOOK_TOLERANCE_SECONDS"), payoutEncryptionKey: payoutKey };

  // Notifications (Phase 9). E-mail is optional: without SMTP settings the queue keeps the rows as PENDING and nothing is sent.
  const adminUrl = (source.ADMIN_URL?.trim() || "http://localhost:3001").replace(/\/+$/, "");
  const smtp = {
    host: source.SMTP_HOST?.trim() || "",
    port: toPositiveInt(source.SMTP_PORT, 587, "SMTP_PORT"),
    secure: source.SMTP_SECURE?.trim().toLowerCase() === "true",
    user: source.SMTP_USER?.trim() || "",
    pass: source.SMTP_PASS?.trim() || "",
    from: source.MAIL_FROM?.trim() || "",
  };
  if (smtp.host && !smtp.from) throw new Error("MAIL_FROM is required when SMTP_HOST is set (e.g. \"ServiceHub <no-reply@yourdomain.com>\")");
  if (Boolean(smtp.user) !== Boolean(smtp.pass)) throw new Error("Set both SMTP_USER and SMTP_PASS, or neither");
  const resendApiKey = source.RESEND_API_KEY?.trim() || "";
  const notifications = {
    smtp,
    resendApiKey,
    emailEnabled: Boolean(smtp.host || resendApiKey),
    outboxIntervalMs: toPositiveInt(source.OUTBOX_INTERVAL_MS, 15_000, "OUTBOX_INTERVAL_MS"),
    outboxMaxAttempts: toPositiveInt(source.OUTBOX_MAX_ATTEMPTS, 5, "OUTBOX_MAX_ATTEMPTS"),
  };

  // Error tracking (optional): set SENTRY_DSN to report unexpected (5xx) errors to Sentry. Nothing is sent without it.
  const monitoring = { sentryDsn: source.SENTRY_DSN?.trim() || undefined, release: source.APP_RELEASE?.trim() || undefined, docsEnabled: (source.ENABLE_API_DOCS?.trim().toLowerCase() ?? (nodeEnv === "production" ? "false" : "true")) === "true" };

  // Subscriptions (Phase 11): how plan fees are collected. Development defaults to "sandbox" (charges succeed at once);
  // production defaults to "manual" (an admin confirms each payment) until a real recurring gateway is plugged in.
  const billing = (source.SUBSCRIPTION_BILLING?.trim().toLowerCase() || (nodeEnv === "production" ? "manual" : "sandbox"));
  if (!["sandbox", "manual"].includes(billing)) throw new Error('SUBSCRIPTION_BILLING must be "sandbox" or "manual"');
  if (nodeEnv === "production" && billing === "sandbox") throw new Error('SUBSCRIPTION_BILLING=sandbox is not allowed in production (it would give every plan away for free). Use "manual".');
  const subscriptions = { billing: billing as "sandbox" | "manual", renewalGraceDays: toPositiveInt(source.SUBSCRIPTION_GRACE_DAYS, 3, "SUBSCRIPTION_GRACE_DAYS") };

  return {
    port,
    nodeEnv,
    databaseUrl,
    cloudinary: cloud,
    corsOrigins,
    appUrl,
    apiPublicUrl,
    webhookPublicUrl,
    adminUrl,
    notifications,
    subscriptions,
    monitoring,
    rateLimit,
    trustProxy,
    jwt,
    payments,
  };
};

export const env = parseEnv(process.env);
