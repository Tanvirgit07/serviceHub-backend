import { prisma } from "../../config/prisma.js";
import { SYSTEM_ROLES } from "./permissions.js";

/** Creates the built-in roles if missing and refreshes their definition. Idempotent (used by seed and tests). */
export const ensureSystemRoles = async () => {
  const roles = [];
  for (const r of SYSTEM_ROLES) {
    roles.push(
      await prisma.adminRole.upsert({
        where: { key: r.key },
        update: { name: r.name, description: r.description, system: true, permissions: r.permissions },
        create: { key: r.key, name: r.name, description: r.description, system: true, permissions: r.permissions },
      }),
    );
  }
  return roles;
};
