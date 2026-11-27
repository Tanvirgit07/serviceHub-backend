import type { NextFunction, Request, Response } from "express";
import { verifyAccessToken } from "../utils/jwt.js";
import type { Role } from "../generated/prisma/enums.js";

/** Fills `req.user` when a valid Bearer token is present; anonymous (or bad-token) requests simply continue. */
const optionalAuth = (req: Request, _res: Response, next: NextFunction) => {
  const [scheme, token] = req.headers.authorization?.split(" ") ?? [];
  if (scheme === "Bearer" && token) {
    try { req.user = verifyAccessToken<{ id: string; email: string; role: Role }>(token); } catch { /* treated as anonymous */ }
  }
  next();
};

(optionalAuth as unknown as { guard: string }).guard = "optional";

export default optionalAuth;
