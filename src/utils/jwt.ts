import jwt from "jsonwebtoken";
import { env } from "../config/env.js";

const ALGORITHMS: jwt.Algorithm[] = ["HS256"];

/**
 * Verify a token against the current secret, then (only while rotating) the previous one. The algorithm is pinned, so a token
 * can never choose how it is verified. Errors are the jsonwebtoken ones (TokenExpiredError / JsonWebTokenError).
 *
 * Rotating a secret without logging everybody out: set JWT_ACCESS_SECRET=<new> and JWT_ACCESS_SECRET_PREVIOUS=<old>, deploy,
 * wait one token lifetime, then remove the *_PREVIOUS variable. New tokens are always signed with the current secret.
 */
const verifyWith = <T>(token: string, current: string, previous?: string): T => {
  try { return jwt.verify(token, current, { algorithms: ALGORITHMS }) as T; }
  catch (e) {
    if (previous && e instanceof jwt.JsonWebTokenError && !(e instanceof jwt.TokenExpiredError)) return jwt.verify(token, previous, { algorithms: ALGORITHMS }) as T;
    throw e;
  }
};

export const verifyAccessToken = <T = { id: string; email: string; role: "CUSTOMER" | "PROVIDER" | "ADMIN" }>(token: string): T => verifyWith<T>(token, env.jwt.accessSecret, env.jwt.accessSecretPrevious);
export const verifyRefreshToken = <T = { id: string; sessionId: string }>(token: string): T => verifyWith<T>(token, env.jwt.refreshSecret, env.jwt.refreshSecretPrevious);
export const SIGN_OPTIONS = { algorithm: "HS256" } as const;
