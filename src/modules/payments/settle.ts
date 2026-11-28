import type { Payment, Prisma } from "../../generated/prisma/client.js";
import type { OrderActor, OrderStatus } from "../../generated/prisma/enums.js";
import AppError from "../../errors/AppError.js";
import { resolveCommission } from "./commission.service.js";
import { credit, debit, lockProviderBalance, postTransaction } from "./ledger.js";
import { fromCents, splitRefund, toCents } from "./money.js";
import { canPay, LIVE_PAYMENT } from "./payment.rules.js";
import { getSetting } from "../platform/platform.service.js";

/**
 * Every money-moving state change lives here and runs INSIDE the caller's DB transaction, together with the ledger
 * lines that describe it. This module is the only writer of `Payment.status` and `Order.paymentStatus`.
 */
type Tx = Prisma.TransactionClient;

export const lockOrder = (tx: Tx, orderId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`order-payment:${orderId}`}, 0))`;

/** order.paymentStatus mirrors the payments of the order: the newest live/collected one, else FAILED if every attempt failed, else UNPAID. */
export const syncOrderPaymentStatus = async (tx: Tx, orderId: string) => {
  const payments = await tx.payment.findMany({ where: { orderId }, orderBy: { createdAt: "desc" }, select: { status: true, method: true, channel: true } });
  const current = payments.find((p) => p.status !== "FAILED");
  const status = current?.status ?? (payments.length ? "FAILED" : "UNPAID");
  await tx.order.update({ where: { id: orderId }, data: { paymentStatus: status, ...(current ? { paymentMethod: current.method, paymentChannel: current.channel } : {}) } });
};

const nextReceiptNo = async (tx: Tx): Promise<string> => {
  const [{ n }] = await tx.$queryRaw<{ n: string }[]>`SELECT nextval('receipt_number_seq')::text AS n`;
  return `RCT-${n}`;
};

export const refundableCents = (p: Pick<Payment, "amount" | "refundedAmount">): number => toCents(p.amount) - toCents(p.refundedAmount);

/** Creates a REQUESTED refund row. Callers validate who may ask and how much; the partial unique index allows one open request per payment. */
export const createRefundRow = (tx: Tx, p: Pick<Payment, "id" | "orderId" | "customerId" | "providerId">, o: { amountCents: number; reason: string; byId: string | null; byRole: OrderActor }) =>
  tx.refund.create({ data: { paymentId: p.id, orderId: p.orderId, customerId: p.customerId, providerId: p.providerId, amount: fromCents(o.amountCents), reason: o.reason, requestedById: o.byId, requestedByRole: o.byRole } });

/** A paid order that ends up cancelled gets a refund request for the whole remaining amount (the admin still decides). */
const autoRefundRequest = async (tx: Tx, p: Payment) => {
  const remaining = refundableCents(p);
  if (remaining <= 0 || !["PAID", "PARTIALLY_REFUNDED"].includes(p.status)) return;
  if (await tx.refund.count({ where: { paymentId: p.id, status: { in: ["REQUESTED", "APPROVED"] } } })) return;
  await createRefundRow(tx, p, { amountCents: remaining, reason: "<p>The order was cancelled after it had been paid.</p>", byId: null, byRole: "SYSTEM" });
};

/* ------------------------------------------------ payment succeeded ------------------------------------------------ */
export interface PaidInfo { gatewayRef?: string; fee?: number; occurredAt?: Date; channel?: string }

/**
 * PENDING|FAILED → PAID (online: the gateway confirmed; cash: the provider collected it). Takes the commission/earning
 * snapshot and posts the sale to the ledger. Returns false (and changes nothing) when the payment is not payable any more.
 */
export const recognizePayment = async (tx: Tx, paymentId: string, info: PaidInfo = {}): Promise<boolean> => {
  const current = await tx.payment.findUnique({ where: { id: paymentId } });
  if (!current || !canPay(current.status, "PAID")) return false;
  await lockOrder(tx, current.orderId);
  // a late success for an abandoned attempt must not create a second live payment for the order
  if (current.status === "FAILED" && (await tx.payment.count({ where: { orderId: current.orderId, id: { not: current.id }, status: { in: [...LIVE_PAYMENT] } } }))) return false;

  const order = await tx.order.findUniqueOrThrow({ where: { id: current.orderId }, select: { id: true, status: true, amount: true, platformFee: true, tax: true, service: { select: { categoryId: true } } } });
  const now = new Date();
  const totalC = toCents(current.amount);
  const feeC = toCents(order.platformFee); const taxC = toCents(order.tax);
  const { rate } = await resolveCommission(order.service.categoryId, current.providerId, now, tx);
  // commission is charged on the service price only, and can never exceed what is left after fee and tax
  const commissionC = Math.min(Math.round((toCents(order.amount) * rate) / 100), Math.max(0, totalC - feeC - taxC));
  const earningC = totalC - commissionC - feeC - taxC;
  const cash = current.method === "CASH";
  const released = cash || order.status === "COMPLETED"; // nothing to wait for

  const claimed = await tx.payment.updateMany({
    where: { id: paymentId, status: current.status },
    data: {
      status: "PAID", paidAt: now, failedAt: null, failureReason: null, receiptNo: await nextReceiptNo(tx),
      ...(info.gatewayRef ? { gatewayRef: info.gatewayRef } : {}), ...(info.channel ? { channel: info.channel } : {}), ...(info.fee !== undefined ? { gatewayFee: info.fee } : {}),
      ...(info.occurredAt ? { lastEventAt: info.occurredAt } : {}),
      commissionRate: rate, commissionAmount: fromCents(commissionC), platformFeeAmount: fromCents(feeC), taxAmount: fromCents(taxC), providerEarning: fromCents(earningC),
      earningReleasedAt: released ? now : null,
    },
  });
  if (claimed.count !== 1) return false;

  await lockProviderBalance(tx, current.providerId);
  const refs = { paymentId, orderId: current.orderId };
  const providerId = current.providerId;
  if (cash) {
    // The provider already holds the customer's cash. What they owe the platform is taken off their balance.
    await postTransaction(tx, {
      kind: "CASH_SETTLEMENT", currency: current.currency, ...refs,
      lines: [debit("PROVIDER_PAYABLE", commissionC + feeC + taxC, { providerId, description: "Commission, fee and tax owed on a cash order" }), credit("PLATFORM_REVENUE", commissionC + feeC, { description: "Commission and platform fee" }), credit("TAX_PAYABLE", taxC)],
    });
  } else {
    await postTransaction(tx, {
      kind: "PAYMENT", currency: current.currency, ...refs,
      lines: [
        debit("GATEWAY_CLEARING", totalC, { description: "Customer payment received" }),
        credit("PLATFORM_REVENUE", commissionC + feeC, { description: "Commission and platform fee" }),
        credit("TAX_PAYABLE", taxC),
        credit(released ? "PROVIDER_PAYABLE" : "PROVIDER_PENDING", earningC, { providerId, description: "Provider earning" }),
      ],
    });
  }
  await tx.order.update({ where: { id: order.id }, data: { commissionRate: rate, commissionAmount: fromCents(commissionC), providerEarning: fromCents(earningC) } });
  await syncOrderPaymentStatus(tx, order.id);
  if (order.status === "CANCELLED") await autoRefundRequest(tx, await tx.payment.findUniqueOrThrow({ where: { id: paymentId } }));
  return true;
};

/** PENDING → FAILED. A failure that arrives after the payment already succeeded is simply not applicable. */
export const failPayment = async (tx: Tx, paymentId: string, reason: string, occurredAt?: Date): Promise<boolean> => {
  const p = await tx.payment.findUnique({ where: { id: paymentId } });
  if (!p || !canPay(p.status, "FAILED")) return false;
  const res = await tx.payment.updateMany({ where: { id: paymentId, status: p.status }, data: { status: "FAILED", failedAt: new Date(), failureReason: reason.slice(0, 200), ...(occurredAt ? { lastEventAt: occurredAt } : {}) } });
  if (res.count !== 1) return false;
  await syncOrderPaymentStatus(tx, p.orderId);
  return true;
};

/* ------------------------------------------------ order lifecycle hook ------------------------------------------------ */
/**
 * Called by `applyTransition` inside its transaction after every status change.
 *  COMPLETED → cash is collected (settled), online earning moves PENDING → PAYABLE (withdrawable)
 *  CANCELLED / NO_SHOW → unpaid attempts are closed; a paid, cancelled order gets a refund request
 */
export const onOrderStatusChanged = async (tx: Tx, orderId: string, to: OrderStatus) => {
  if (to === "COMPLETED") {
    const payments = await tx.payment.findMany({ where: { orderId, status: { in: ["PENDING", "PAID", "PARTIALLY_REFUNDED"] } } });
    // The customer chose cash at booking but never pressed "confirm cash" at checkout: the cash was still collected, so the
    // payment is created now — otherwise the provider would keep the money and the platform would never book its commission.
    if (payments.length === 0) {
      const o = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { paymentMethod: true, paymentStatus: true, customerId: true, providerId: true, total: true } });
      if (o.paymentMethod === "CASH" && o.paymentStatus !== "PAID" && o.paymentStatus !== "REFUNDED") {
        const { currency } = await getSetting("general");
        const created = await tx.payment.create({ data: { method: "CASH", gateway: "cash", currency, orderId, customerId: o.customerId, providerId: o.providerId, amount: o.total } });
        payments.push(created);
      }
    }
    for (const p of payments) {
      if (p.status === "PENDING" && p.method === "CASH") await recognizePayment(tx, p.id);
      else if (p.status !== "PENDING") await releaseEarning(tx, p);
    }
  } else if (to === "CANCELLED" || to === "NO_SHOW") {
    const payments = await tx.payment.findMany({ where: { orderId, status: { in: [...LIVE_PAYMENT] } } });
    for (const p of payments) {
      if (p.status === "PENDING") await failPayment(tx, p.id, to === "CANCELLED" ? "The order was cancelled" : "The customer did not show up");
      else if (to === "CANCELLED") await autoRefundRequest(tx, p);
    }
  }
};

/** PROVIDER_PENDING → PROVIDER_PAYABLE for what is left of the earning after refunds that happened before completion. */
const releaseEarning = async (tx: Tx, listed: Payment) => {
  await lockProviderBalance(tx, listed.providerId); // refunds take the same lock, so the figures read below cannot change under us
  const p = await tx.payment.findUniqueOrThrow({ where: { id: listed.id } });
  if (p.earningReleasedAt || p.method === "CASH" || p.providerEarning === null) return;
  const res = await tx.payment.updateMany({ where: { id: p.id, earningReleasedAt: null }, data: { earningReleasedAt: new Date() } });
  if (res.count !== 1) return;
  const paidC = toCents(p.amount);
  const earningC = toCents(p.providerEarning);
  const refundedEarningC = paidC > 0 ? Math.round((earningC * toCents(p.refundedAmount)) / paidC) : 0;
  const left = earningC - refundedEarningC;
  await postTransaction(tx, {
    kind: "EARNING_RELEASE", currency: p.currency, paymentId: p.id, orderId: p.orderId,
    lines: [debit("PROVIDER_PENDING", left, { providerId: p.providerId, description: "Order completed" }), credit("PROVIDER_PAYABLE", left, { providerId: p.providerId, description: "Earning is now withdrawable" })],
  });
};

/* ------------------------------------------------ refund processed ------------------------------------------------ */
/** Reverses `amountCents` of a collected payment in the books and updates the payment/order status. Idempotence is the caller's refund-status claim. */
export const applyRefund = async (tx: Tx, paymentId: string, refundId: string, amountCents: number): Promise<string | null> => {
  const owner = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { providerId: true } });
  await lockProviderBalance(tx, owner.providerId);
  const p = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
  const paidC = toCents(p.amount); const prevC = toCents(p.refundedAmount);
  if (!["PAID", "PARTIALLY_REFUNDED"].includes(p.status) || amountCents <= 0 || prevC + amountCents > paidC) throw new AppError("This payment cannot be refunded by that amount", 409);
  const status = prevC + amountCents === paidC ? "REFUNDED" : "PARTIALLY_REFUNDED";
  if (!canPay(p.status, status)) throw new AppError("This payment cannot be refunded any more", 409);

  const claimed = await tx.payment.updateMany({ where: { id: p.id, refundedAmount: p.refundedAmount, status: p.status }, data: { status, refundedAmount: fromCents(prevC + amountCents) } });
  if (claimed.count !== 1) throw new AppError("This payment was just changed by someone else. Try again.", 409);

  const taxC = toCents(p.taxAmount ?? 0); const revC = toCents(p.commissionAmount ?? 0) + toCents(p.platformFeeAmount ?? 0);
  const earnC = paidC - revC - taxC;
  const [revShare, taxShare, earnShare] = splitRefund([revC, taxC, earnC], paidC, prevC, amountCents) as [number, number, number];
  const providerId = p.providerId;
  const refs = { paymentId: p.id, orderId: p.orderId, refundId };
  const transactionId = p.method === "CASH"
    // The provider hands the cash back to the customer themselves; the platform gives its commission, fee and tax share back to the provider.
    ? await postTransaction(tx, { kind: "REFUND", currency: p.currency, ...refs, lines: [debit("PLATFORM_REVENUE", revShare, { description: "Refund: commission and fee returned" }), debit("TAX_PAYABLE", taxShare), credit("PROVIDER_PAYABLE", revShare + taxShare, { providerId, description: "Refund: owed amount returned to the provider" })] })
    : await postTransaction(tx, {
      kind: "REFUND", currency: p.currency, ...refs,
      lines: [
        credit("GATEWAY_CLEARING", amountCents, { description: "Refund sent to the customer" }),
        debit("PLATFORM_REVENUE", revShare, { description: "Refund: commission and fee returned" }),
        debit("TAX_PAYABLE", taxShare),
        debit(p.earningReleasedAt ? "PROVIDER_PAYABLE" : "PROVIDER_PENDING", earnShare, { providerId, description: "Refund: provider earning reversed" }),
      ],
    });
  await syncOrderPaymentStatus(tx, p.orderId);
  return transactionId;
};
