import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import AppError from "../errors/AppError.js";
import { getSetting } from "../modules/platform/platform.service.js";
import { stripHtml } from "../utils/sanitizeHtml.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** Always reachable during maintenance: sign-in/refresh/logout, health checks, the public flag itself, the admin console. */
const EXEMPT_PREFIXES = ["/auth", "/health", "/public", "/admin"];

const isAdminToken = (req: Request) => {
  const [scheme, token] = req.headers.authorization?.split(" ") ?? [];
  if (scheme !== "Bearer" || !token) return false;
  try { return (jwt.verify(token, env.jwt.accessSecret) as { role?: string }).role === "ADMIN"; } catch { return false; }
};

/**
 * Maintenance mode: while it is on, public/customer/provider WRITE requests answer 503. Reads keep working so
 * the site can still render its banner; administrators are exempt so they can switch it off again.
 */
const maintenanceMode = async (req: Request, _res: Response, next: NextFunction) => {
  if (SAFE_METHODS.has(req.method)) return next();
  if (EXEMPT_PREFIXES.some((p) => req.path === p || req.path.startsWith(`${p}/`))) return next();

  const { enabled, message } = await getSetting("maintenance");
  if (!enabled || isAdminToken(req)) return next();

  throw new AppError(stripHtml(message).trim() || "The platform is under maintenance. Please try again later.", 503);
};

export default maintenanceMode;
