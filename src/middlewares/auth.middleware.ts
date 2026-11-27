import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import AppError from "../errors/AppError.js";
import { verifyAccessToken } from "../utils/jwt.js";
import type { Role } from "../generated/prisma/enums.js";

const authMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  // 1. Get authorization header
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    throw new AppError("Authentication required", 401);
  }

  // 2. Extract token
  const [scheme, token] = authHeader.split(" ");

  if (scheme !== "Bearer" || !token) {
    throw new AppError("Invalid authorization format", 401);
  }

  try {
    // 3. Verify access token
    const decoded = verifyAccessToken<{ id: string; email: string; role: Role }>(token);

    // 4. Attach authenticated user to request
    req.user = decoded;

    // 5. Continue to next middleware/controller
    next();
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      throw new AppError("Token expired", 401);
    }
    if (error instanceof jwt.JsonWebTokenError) {
      throw new AppError("Invalid token", 401);
    }
    throw new AppError("Authentication failed", 401);
  }
};

/** marker read by the route registry (API docs + the automated route audit) */
(authMiddleware as unknown as { guard: string }).guard = "auth";

export default authMiddleware;