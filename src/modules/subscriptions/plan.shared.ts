import type { BillingInterval, Plan, Subscription } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { env } from "../../config/env.js";

export const DAY_MS = 86_400_000;
export const INTERVALS = ["MONTHLY", "YEARLY"] as const;
const num = (v: unknown) => Number(v);

/** One billing period after `from` (calendar month / year, in UTC). */
export const addPeriod = (from: Date, interval: BillingInterval): Date => {
  const d = new Date(from);
  if (interval === "YEARLY") d.setUTCFullYear(d.getUTCFullYear() + 1); else d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
};
export const priceOf = (p: Pick<Plan, "monthlyPrice" | "yearlyPrice">, interval: BillingInterval) => num(interval === "YEARLY" ? p.yearlyPrice : p.monthlyPrice);
/** what the plan costs per month, whichever way it is billed (for MRR and for deciding "upgrade vs downgrade") */
export const monthlyEquivalent = (p: Pick<Plan, "monthlyPrice" | "yearlyPrice">, interval: BillingInterval) => (interval === "YEARLY" ? num(p.yearlyPrice) / 12 : num(p.monthlyPrice));
export const cents = (v: number) => Math.round(v * 100);

export const toPlanDto = (p: Plan) => ({
  id: p.id, key: p.key, name: p.name, description: p.description, monthlyPrice: num(p.monthlyPrice), yearlyPrice: num(p.yearlyPrice), commissionDiscount: num(p.commissionDiscount),
  maxServices: p.maxServices, maxStaff: p.maxStaff, features: p.features, trialDays: p.trialDays, isActive: p.isActive, isPopular: p.isPopular, isDefault: p.isDefault, sortOrder: p.sortOrder,
});

/** The plan everybody starts on. Created on demand if somebody deleted it by hand, so the platform never ends up without one. */
export const getDefaultPlan = async (): Promise<Plan> => {
  const found = await prisma.plan.findFirst({ where: { isDefault: true }, orderBy: { sortOrder: "asc" } });
  if (found) return found;
  return prisma.plan.upsert({
    where: { key: "free" }, update: { isDefault: true, isActive: true },
    create: { key: "free", name: "Free", description: "<p>Get started on ServiceHub.</p>", maxServices: 3, maxStaff: 1, features: ["Basic business profile", "Up to 3 services"], isDefault: true, sortOrder: 1 },
  });
};

/**
 * A subscription gives access while it is TRIALING (until the trial ends) or ACTIVE (until the paid period ends, plus a short
 * grace period while a renewal payment is still being confirmed). Everything else falls back to the default plan.
 */
export const isLive = (s: Pick<Subscription, "status" | "currentPeriodEnd"> | null | undefined, now = new Date()): boolean => {
  if (!s) return false;
  if (s.status === "TRIALING") return s.currentPeriodEnd.getTime() > now.getTime();
  if (s.status === "ACTIVE") return s.currentPeriodEnd.getTime() + env.subscriptions.renewalGraceDays * DAY_MS > now.getTime();
  return false;
};

export const loadSubscription = (providerId: string) => prisma.subscription.findUnique({ where: { providerId }, include: { plan: true, pendingPlan: true } });

/** The plan that applies to this provider right now. */
export const getEffectivePlan = async (providerId: string, now = new Date()): Promise<Plan> => {
  const sub = await loadSubscription(providerId);
  return sub && isLive(sub, now) ? sub.plan : getDefaultPlan();
};

export const getUsage = async (providerId: string) => {
  const [services, staff] = await Promise.all([
    prisma.service.count({ where: { providerId, deletedAt: null } }),
    prisma.staffMember.count({ where: { business: { accountId: providerId } } }),
  ]);
  return { services, staff };
};

export type PlanResource = "services" | "staff";
const LABEL: Record<PlanResource, string> = { services: "services", staff: "team members" };

/**
 * Plan limits for creating things. Call it BEFORE creating a service / staff member:
 *   await assertWithinPlan(providerId, "services");
 * Existing items above a lowered limit are kept ("grandfathered"); only adding more is blocked.
 */
export const assertWithinPlan = async (providerId: string, resource: PlanResource): Promise<void> => {
  const [plan, usage] = await Promise.all([getEffectivePlan(providerId), getUsage(providerId)]);
  const max = resource === "services" ? plan.maxServices : plan.maxStaff;
  if (usage[resource] >= max) throw new AppError(`Your ${plan.name} plan allows up to ${max} ${LABEL[resource]}. Upgrade your plan to add more.`, 403);
};

/** Would this provider's current usage fit on `plan`? Used before a downgrade is scheduled. */
export const checkFits = async (providerId: string, plan: Pick<Plan, "name" | "maxServices" | "maxStaff">) => {
  const usage = await getUsage(providerId);
  const problems: string[] = [];
  if (usage.services > plan.maxServices) problems.push(`you have ${usage.services} services (the ${plan.name} plan allows ${plan.maxServices})`);
  if (usage.staff > plan.maxStaff) problems.push(`you have ${usage.staff} team members (the ${plan.name} plan allows ${plan.maxStaff})`);
  return { ok: problems.length === 0, problems, usage };
};
