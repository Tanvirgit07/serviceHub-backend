import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { ACTIONS, MODULES, normalizePermissions, SUPER_ADMIN_KEY } from "./permissions.js";

/**
 * Nobody can hand out more power than they hold. An admin who may manage staff / roles can only create or assign roles whose
 * permissions are a SUBSET of their own; only a Super Admin can grant everything (including the Super Admin role itself).
 * Without this rule a "Staff → edit" role would be a back door to Super Admin.
 */
export const assertCanGrant = async (actorId: string, permissions: unknown): Promise<void> => {
  const actor = await prisma.account.findUnique({ where: { id: actorId }, select: { adminRole: { select: { key: true, permissions: true } } } });
  if (actor?.adminRole?.key === SUPER_ADMIN_KEY) return;
  const mine = normalizePermissions(actor?.adminRole?.permissions);
  const wanted = normalizePermissions(permissions);
  for (const m of MODULES) for (const a of ACTIONS) {
    if (wanted[m][a] && !mine[m][a]) throw new AppError(`You can't grant "${a}" on ${m}: you don't have that permission yourself.`, 403);
  }
};
