import { hasTestDb } from "./db.js";

/**
 * Plan limits (Phase 11) would stop tests that create many services / staff members for one provider.
 * Call `roomyFreePlan()` in `before` and the returned function in `after`: the default plan gets generous limits and its old values come back.
 */
export const roomyFreePlan = async () => {
  if (!hasTestDb()) return async () => {};
  const { prisma } = await import("../../src/config/prisma.js");
  const plan = await prisma.plan.findFirstOrThrow({ where: { isDefault: true } });
  await prisma.plan.update({ where: { id: plan.id }, data: { maxServices: 10_000, maxStaff: 10_000 } });
  return async () => { await prisma.plan.update({ where: { id: plan.id }, data: { maxServices: plan.maxServices, maxStaff: plan.maxStaff } }); };
};
