import type { Order, OrderEvent } from "../../generated/prisma/client.js";

/**
 * Called after every committed timeline event (create, confirm, cancel, …). Intentionally a no-op:
 * Phase 9 (notifications) fills it in, the call sites already exist so nothing else has to change.
 */
export const notifyOrderEvent = async (_order: Order, _event: OrderEvent): Promise<void> => {};
