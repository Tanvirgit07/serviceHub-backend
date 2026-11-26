import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { prisma } from "../config/prisma.js";
import AppError from "../errors/AppError.js";

/**
 * Mounted once in front of every authenticated module (everything except /auth and /health).
 * If the request carries a valid access token whose account has since been suspended, deactivated or
 * deleted, it is rejected immediately — a suspension does not have to wait for the token to expire.
 * Requests without a (valid) token pass through untouched; `authMiddleware` still enforces login per route.
 */
const blockInactiveAccounts = async (req: Request, _res: Response, next: NextFunction) => {
  const header = req.headers.authorization;
  const [scheme, token] = header?.split(" ") ?? [];
  if (scheme !== "Bearer" || !token) return next();

  let id: string;
  try {
    id = (jwt.verify(token, env.jwt.accessSecret) as { id: string }).id;
  } catch {
    return next(); // authMiddleware will produce the proper 401 where login is required
  }

  const account = await prisma.account.findUnique({ where: { id }, select: { status: true, deletedAt: true } });
  if (!account || account.deletedAt) throw new AppError("Authentication required", 401);
  if (account.status === "SUSPENDED") throw new AppError("Your account has been suspended. Please contact support.", 403);
  if (account.status !== "ACTIVE") throw new AppError("Your account is not active.", 403);
  next();
};

export default blockInactiveAccounts;
