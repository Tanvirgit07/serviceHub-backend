import { prisma } from "../../config/prisma.js";
import { logger } from "../../utils/logger.js";
import { getSetting } from "../platform/platform.service.js";
import { applyTransition, SYSTEM_ACTOR } from "./order.shared.js";

export const PENDING_EXPIRY_HOURS = 48;
export const MAINTENANCE_INTERVAL_MS = 10 * 60_000;
const BATCH = 200;

/**
 * Housekeeping, safe to run any number of times (every transition is conditional, so overlapping runs are harmless):
 *  1. auto-complete CONFIRMED / IN_PROGRESS orders whose end time is more than `booking.autoCompleteDays` days ago
 *  2. expire PENDING orders nobody accepted within 48 hours (or whose booking time already passed) → CANCELLED by SYSTEM
 */
export const runOrderMaintenance = async (now = new Date()) => {
  const { autoCompleteDays } = await getSetting("booking");
  const completeBefore = new Date(now.getTime() - autoCompleteDays * 86_400_000);
  const expireBefore = new Date(now.getTime() - PENDING_EXPIRY_HOURS * 3_600_000);
  let completed = 0;
  let expired = 0;

  const toComplete = await prisma.order.findMany({
    where: {
      status: { in: ["CONFIRMED", "IN_PROGRESS"] },
      // legacy rows have no schedule: they are judged by their last update
      OR: [{ endsAt: { lt: completeBefore } }, { endsAt: null, updatedAt: { lt: completeBefore } }],
    },
    take: BATCH,
  });
  for (const order of toComplete) {
    try {
      await applyTransition(order, "COMPLETED", SYSTEM_ACTOR, {
        type: "auto_completed", title: "Completed automatically", note: `No update for ${autoCompleteDays} day(s) after the booking.`, data: { completedAt: now, startedAt: order.startedAt ?? undefined },
      });
      completed++;
    } catch (e) { logger.warn("order auto-complete skipped", { orderId: order.id, error: e instanceof Error ? e.message : "unknown" }); }
  }

  const toExpire = await prisma.order.findMany({
    where: { status: "PENDING", OR: [{ createdAt: { lt: expireBefore } }, { scheduledAt: { lt: now } }] },
    take: BATCH,
  });
  for (const order of toExpire) {
    try {
      const reason = "The provider did not confirm this booking in time.";
      await applyTransition(order, "CANCELLED", SYSTEM_ACTOR, { type: "expired", title: "Expired without a response", note: reason, data: { cancelledAt: now, cancelledBy: "SYSTEM", cancelReason: reason } });
      expired++;
    } catch (e) { logger.warn("order expiry skipped", { orderId: order.id, error: e instanceof Error ? e.message : "unknown" }); }
  }
  return { completed, expired };
};

/** Starts the periodic run (called from `server.ts` only). The timer never keeps the process alive. */
export const startOrderMaintenance = () => {
  const timer = setInterval(() => {
    runOrderMaintenance().catch((e) => logger.error("order maintenance failed", { error: e instanceof Error ? e.message : "unknown" }));
  }, MAINTENANCE_INTERVAL_MS);
  timer.unref();
  return timer;
};
