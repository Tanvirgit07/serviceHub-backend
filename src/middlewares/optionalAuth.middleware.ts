import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import type { Role } from "../generated/prisma/enums.js";

/** Fills `req.user` when a valid Bearer token is present; anonymous (or bad-token) requests simply continue. */
const optionalAuth = (req: Request, _res: Response, next: NextFunction) => {
  const [scheme, token] = req.headers.authorization?.split(" ") ?? [];
  if (scheme === "Bearer" && token) {
    try { req.user = jwt.verify(token, env.jwt.accessSecret) as { id: string; email: string; role: Role }; } catch { /* treated as anonymous */ }
  }
  next();
};

export default optionalAuth;
