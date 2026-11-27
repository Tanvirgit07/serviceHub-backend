import type { SubscriptionInvoice } from "../../generated/prisma/client.js";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import { logger } from "../../utils/logger.js";
import { checkFits, DAY_MS, getDefaultPlan, priceOf } from "./plan.shared.js";
import { chargeAndRecord } from "./subscription.service.js";
import { notifySubscription } from "./subscription.notify.js";

export const SUBSCRIPTION_MAINTENANCE_INTERVAL_MS = 60 * 60_000;
const BATCH = 200;
const TRIAL_REMINDER_DAYS = 3;

export interface MaintenanceResult { renewed: number; trialsConverted: number; cancelled: number; expired: number; reminders: number; pendingInvoices: number }

/**
 * Hourly housekeeping, safe to run any number of times (each step is conditional on the row's state):
 *  1. period over + "cancel at period end" → CANCELLED (the provider falls back to the free plan)
 *  2. period over, trial → charge the plan; paid → ACTIVE, otherwise EXPIRED
 *  3. period over, active → apply a scheduled downgrade (only if the usage fits), charge the next period; manual billing leaves a PENDING invoice
 *  4. active with an unpaid renewal invoice older than the grace period → EXPIRED (free plan)
 *  5. trials that end within 3 days → one reminder
 */
export const runSubscriptionMaintenance = async (now = new Date()): Promise<MaintenanceResult> => {
  const out: MaintenanceResult = { renewed: 0, trialsConverted: 0, cancelled: 0, expired: 0, reminders: 0, pendingInvoices: 0 };
  const defaultPlan = await getDefaultPlan();

  const due = await prisma.subscription.findMany({ where: { status: { in: ["ACTIVE", "TRIALING"] }, currentPeriodEnd: { lte: now } }, include: { plan: true, pendingPlan: true }, take: BATCH });
  for (const sub of due) {
    try {
      // an unpaid renewal invoice means step 4's grace period governs, not a second renewal
      const unpaid = await prisma.subscriptionInvoice.findFirst({ where: { subscriptionId: sub.id, status: "PENDING", periodStart: { gte: sub.currentPeriodEnd } } });
      if (unpaid) continue;

      if (sub.cancelAtPeriodEnd) {
        const r = await prisma.subscription.updateMany({ where: { id: sub.id, status: sub.status }, data: { status: "CANCELLED", cancelledAt: now } });
        if (r.count === 1) { out.cancelled++; await notifySubscription(sub.providerId, "ended", "Your subscription ended", `You're back on the ${defaultPlan.name} plan. You can subscribe again any time.`); }
        continue;
      }
      let plan = sub.plan; let interval = sub.interval;
      if (sub.pendingPlan && sub.pendingPlan.isActive) {
        const fit = await checkFits(sub.providerId, sub.pendingPlan);
        if (fit.ok) { plan = sub.pendingPlan; interval = sub.pendingInterval ?? sub.interval; }
        else await notifySubscription(sub.providerId, "downgrade_blocked", "Plan change skipped", `You still have more than the ${sub.pendingPlan.name} plan allows (${fit.problems.join(" and ")}), so we kept ${sub.plan.name}.`, { email: false });
      }
      if (priceOf(plan, interval) <= 0) { // a free plan ending its "period": simply go back to the default plan
        await prisma.subscription.update({ where: { id: sub.id }, data: { status: "CANCELLED", cancelledAt: now } });
        out.cancelled++; continue;
      }
      const wasTrial = sub.status === "TRIALING";
      const inv = await chargeAndRecord({ providerId: sub.providerId, subscriptionId: sub.id, plan, interval, periodStart: wasTrial ? now : sub.currentPeriodEnd, note: wasTrial ? "Trial ended" : "Renewal" });
      if (inv.status === "PAID") {
        if (wasTrial) out.trialsConverted++; else out.renewed++;
        await notifySubscription(sub.providerId, "renewed", wasTrial ? `${plan.name} plan started` : `${plan.name} plan renewed`, `We charged ${Number(inv.amount).toFixed(2)} ${inv.currency}. Next renewal: ${inv.periodEnd.toDateString()}.`);
      } else {
        out.pendingInvoices++;
        if (wasTrial) { await prisma.subscription.update({ where: { id: sub.id }, data: { status: "EXPIRED" } }); out.expired++; }
      }
    } catch (e) { logger.warn("subscription renewal skipped", { subscriptionId: sub.id, error: e instanceof Error ? e.message : "unknown" }); }
  }

  // step 4: a renewal that was never paid
  const graceMs = env.subscriptions.renewalGraceDays * DAY_MS;
  const stale = await prisma.subscriptionInvoice.findMany({ where: { status: "PENDING", subscription: { status: "ACTIVE", currentPeriodEnd: { lte: new Date(now.getTime() - graceMs) } } }, include: { subscription: true }, take: BATCH });
  for (const inv of stale as (SubscriptionInvoice & { subscription: { id: string; providerId: string } })[]) {
    const r = await prisma.subscription.updateMany({ where: { id: inv.subscriptionId, status: "ACTIVE" }, data: { status: "EXPIRED" } });
    if (r.count === 1) { out.expired++; await notifySubscription(inv.subscription.providerId, "expired", "Your plan expired", `We didn't receive payment for invoice ${inv.number}, so you're back on the ${defaultPlan.name} plan. Pay the invoice to restore it.`); }
  }

  // step 5: trial reminders
  const soon = await prisma.subscription.findMany({ where: { status: "TRIALING", trialReminderSentAt: null, currentPeriodEnd: { gt: now, lte: new Date(now.getTime() + TRIAL_REMINDER_DAYS * DAY_MS) } }, include: { plan: true }, take: BATCH });
  for (const sub of soon) {
    const r = await prisma.subscription.updateMany({ where: { id: sub.id, trialReminderSentAt: null }, data: { trialReminderSentAt: now } });
    if (r.count === 1) { out.reminders++; await notifySubscription(sub.providerId, "trial_ending", "Your trial ends soon", `Your ${sub.plan.name} trial ends on ${sub.currentPeriodEnd.toDateString()}. Cancel before then if you don't want to be charged.`); }
  }
  return out;
};

let timer: NodeJS.Timeout | null = null;
export const startSubscriptionMaintenance = () => {
  if (timer || env.nodeEnv === "test") return;
  const tick = () => runSubscriptionMaintenance().catch((e) => logger.error("subscription maintenance failed", { error: e instanceof Error ? e.message : "unknown" }));
  timer = setInterval(tick, SUBSCRIPTION_MAINTENANCE_INTERVAL_MS);
  timer.unref();
  void tick();
};
export const stopSubscriptionMaintenance = () => { if (timer) clearInterval(timer); timer = null; };
