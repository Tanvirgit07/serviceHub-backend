import type { NextFunction, Request, Response } from "express";
import { prisma } from "../config/prisma.js";
import AppError from "../errors/AppError.js";
import { can, SUPER_ADMIN_KEY, type ActionName, type ModuleName } from "../modules/admin_roles/permissions.js";

/**
 * Admin RBAC: `router.get("/", authMiddleware, requirePermission("Customers", "view"), handler)`.
 * Permissions are read from the database on every request, so role edits and deactivations apply
 * immediately. The super admin role bypasses the matrix.
 */
const requirePermission = (module: ModuleName, action: ActionName) => {
  const guard = async (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) throw new AppError("Authentication required", 401);

    const account = await prisma.account.findUnique({
      where: { id: req.user.id },
      select: { role: true, status: true, deletedAt: true, adminRole: { select: { key: true, permissions: true } } },
    });

    if (!account || account.deletedAt || account.role !== "ADMIN") throw new AppError("You are not authorized", 403);
    if (account.status !== "ACTIVE") throw new AppError("Your account is not active.", 403);

    const allowed = account.adminRole?.key === SUPER_ADMIN_KEY || can(account.adminRole?.permissions, module, action);
    if (!allowed) throw new AppError(`You do not have permission to ${action} ${module.toLowerCase()}`, 403);

    next();
  };
  (guard as unknown as { permission: { module: ModuleName; action: ActionName } }).permission = { module, action }; // read by the route registry
  return guard;
};

export default requirePermission;
