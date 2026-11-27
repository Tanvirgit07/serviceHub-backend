import type { OrderStatus } from "../../generated/prisma/enums.js";

/**
 * THE order state machine. Every endpoint (customer, provider, admin, the maintenance job and the legacy
 * `/order` routes) goes through `assertTransition`; nothing else decides whether a status may change.
 * Who may trigger which transition is enforced by the individual endpoints on top of this map.
 */
export const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PENDING: ["CONFIRMED", "CANCELLED"],
  // CONFIRMED → COMPLETED: providers that never press "start", the auto-complete job and the legacy status route
  CONFIRMED: ["IN_PROGRESS", "COMPLETED", "CANCELLED", "NO_SHOW"],
  IN_PROGRESS: ["COMPLETED", "CANCELLED"],
  COMPLETED: [],
  CANCELLED: [],
  NO_SHOW: [],
};

/** Statuses that still occupy the provider's time. */
export const ACTIVE_STATUSES: readonly OrderStatus[] = ["PENDING", "CONFIRMED", "IN_PROGRESS"];
/** Statuses that count against the provider's daily limit and block a slot (a finished job still happened that day). */
export const BOOKING_STATUSES: readonly OrderStatus[] = ["PENDING", "CONFIRMED", "IN_PROGRESS", "COMPLETED"];

export const canTransition = (from: OrderStatus, to: OrderStatus): boolean => ALLOWED_TRANSITIONS[from].includes(to);
