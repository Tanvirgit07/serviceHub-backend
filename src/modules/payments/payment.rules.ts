import type { PaymentStatus, PayoutStatus, RefundStatus } from "../../generated/prisma/enums.js";

/**
 * THE payment state machine. `settle.ts` is the only code that changes `Payment.status` and it asks `canPay` first.
 * FAILED → PAID exists on purpose: a gateway can report a late success after an earlier failure notification.
 */
export const PAYMENT_TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  UNPAID: [],
  PENDING: ["PAID", "FAILED"],
  FAILED: ["PAID"],
  PAID: ["PARTIALLY_REFUNDED", "REFUNDED"],
  PARTIALLY_REFUNDED: ["PARTIALLY_REFUNDED", "REFUNDED"],
  REFUNDED: [],
};
export const canPay = (from: PaymentStatus, to: PaymentStatus): boolean => PAYMENT_TRANSITIONS[from].includes(to);

export const REFUND_TRANSITIONS: Record<RefundStatus, readonly RefundStatus[]> = {
  REQUESTED: ["APPROVED", "REJECTED"],
  APPROVED: ["PROCESSED", "REQUESTED", "REJECTED"], // back to REQUESTED when the gateway refused (compensation)
  REJECTED: [],
  PROCESSED: [],
};

export const PAYOUT_TRANSITIONS: Record<PayoutStatus, readonly PayoutStatus[]> = {
  REQUESTED: ["APPROVED", "PROCESSING", "PAID", "REJECTED"],
  APPROVED: ["PROCESSING", "PAID", "REJECTED"],
  PROCESSING: ["PAID", "REJECTED"],
  REJECTED: [],
  PAID: [],
};

/** Payments that count as "the" payment of an order (what the partial unique index protects). */
export const LIVE_PAYMENT: readonly PaymentStatus[] = ["PENDING", "PAID", "PARTIALLY_REFUNDED"];
/** A payout in one of these statuses has already reserved part of the provider's balance. */
export const PAYOUT_RESERVING: readonly PayoutStatus[] = ["REQUESTED", "APPROVED", "PROCESSING"];
