import type { CorsOptions } from "cors";
import { env } from "./env.js";

/**
 * Whitelist CORS: only the origins listed in CORS_ORIGINS (website + admin dashboard) may call the API
 * from a browser. Requests without an Origin header (curl, server-to-server, health checks) are allowed.
 */
export const isAllowedOrigin = (origin: string | undefined): boolean => {
  if (!origin) return true;
  if (env.corsOrigins.includes(origin)) return true;
  if (origin === env.apiPublicUrl) return true;
  try {
    const u = new URL(origin);
    if (u.protocol === "https:" && u.hostname.endsWith(".vercel.app")) return true;
  } catch {
    // invalid origin
  }
  return false;
};

export const corsOptions: CorsOptions = {
  origin(origin, callback) {
    if (isAllowedOrigin(origin)) return callback(null, true);
    callback(null, false);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id"],
  exposedHeaders: ["X-Request-Id"],
  maxAge: 600,
};
