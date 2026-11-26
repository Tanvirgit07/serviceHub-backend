import type { CorsOptions } from "cors";
import { env } from "./env.js";

/**
 * Whitelist CORS: only the origins listed in CORS_ORIGINS (website + admin dashboard) may call the API
 * from a browser. Requests without an Origin header (curl, server-to-server, health checks) are allowed.
 */
export const corsOptions: CorsOptions = {
  origin(origin, callback) {
    if (!origin || env.corsOrigins.includes(origin)) return callback(null, true);
    callback(null, false);
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id"],
  exposedHeaders: ["X-Request-Id"],
  maxAge: 600,
};
