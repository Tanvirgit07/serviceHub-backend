import { rateLimit } from "express-rate-limit";
import { env } from "../config/env.js";

const tooMany = {
  success: false,
  message: "Too many attempts. Please wait a few minutes and try again.",
};

/** Brute-force protection for /auth/* (per IP). Disabled in the test environment. */
export const authRateLimiter = rateLimit({
  windowMs: env.rateLimit.windowMs,
  limit: env.rateLimit.authMax,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: () => env.nodeEnv === "test",
  message: tooMany,
});

/** Factory used by tests (and later by sensitive endpoints such as password reset). */
export const createRateLimiter = (limit: number, windowMs: number) =>
  rateLimit({ windowMs, limit, standardHeaders: "draft-7", legacyHeaders: false, message: tooMany });

/** Flood guard for the whole API (per IP). Health checks and the realtime stream are exempt; disabled in tests. */
export const apiRateLimiter = rateLimit({
  windowMs: env.rateLimit.apiWindowMs,
  limit: env.rateLimit.apiMax,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: (req) => env.nodeEnv === "test" || req.path.startsWith("/health") || req.path === "/me/stream",
  message: { success: false, message: "Too many requests. Please slow down and try again in a moment." },
});
