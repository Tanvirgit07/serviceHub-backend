import "dotenv/config";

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
  };
};

export const env = parseEnv(process.env);
