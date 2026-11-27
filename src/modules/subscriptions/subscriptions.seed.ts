import { prisma } from "../../config/prisma.js";
import { addPeriod } from "./plan.shared.js";

/**
 * Demo providers get paid subscriptions so their dashboards show Pro / Business features out of the box
 * (and are not held to the Free plan's 3 services / 1 team member). Idempotent: a provider that already has a subscription is left alone.
 */
const DEMO: { email: string; plan: "pro" | "business"; interval: "MONTHLY" | "YEARLY" }[] = [];

export const seedDemoSubscriptions = async () => {
  const [plans, providers] = await Promise.all([
    prisma.plan.findMany({ where: { key: { in: ["pro", "business"] } } }),
    prisma.account.findMany({ where: { role: "PROVIDER", email: { endsWith: "@example.com" }, deletedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true, email: true } }),
  ]);
  const byKey = new Map(plans.map((p) => [p.key, p]));
  const now = new Date();
  let created = 0;
  for (const [i, p] of providers.entries()) {
    const spec = DEMO.find((d) => d.email === p.email) ?? { plan: i % 2 === 0 ? ("business" as const) : ("pro" as const), interval: i % 3 === 0 ? ("YEARLY" as const) : ("MONTHLY" as const) };
    const plan = byKey.get(spec.plan);
    if (!plan || (await prisma.subscription.findUnique({ where: { providerId: p.id } }))) continue;
    const price = Number(spec.interval === "YEARLY" ? plan.yearlyPrice : plan.monthlyPrice);
    const sub = await prisma.subscription.create({ data: { providerId: p.id, planId: plan.id, interval: spec.interval, status: "ACTIVE", currentPeriodStart: now, currentPeriodEnd: addPeriod(now, spec.interval), trialUsed: true } });
    await prisma.subscriptionInvoice.create({ data: { subscriptionId: sub.id, providerId: p.id, planId: plan.id, planName: plan.name, interval: spec.interval, amount: price, currency: "USD", status: "PAID", periodStart: now, periodEnd: sub.currentPeriodEnd, paidAt: now, reference: "SEED", note: "Demo subscription" } });
    created++;
  }
  return created;
};
