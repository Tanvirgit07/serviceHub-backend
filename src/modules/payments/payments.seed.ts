import { prisma } from "../../config/prisma.js";
import { getSetting } from "../platform/platform.service.js";
import { applyRefund, createRefundRow, recognizePayment, refundableCents } from "./settle.js";

/** Demo money for the seeded orders: 9003 paid (in progress), 9004 paid + completed (+ a pending partial refund request), 9005 paid then cancelled and fully refunded. Idempotent. */
export const seedDemoPayments = async () => {
  const { currency } = await getSetting("general");
  const demo: { number: string; method: "CARD" | "BKASH"; refund?: "pending-partial" | "full" }[] = [
    { number: "ORD-9003", method: "CARD" }, { number: "ORD-9004", method: "BKASH", refund: "pending-partial" }, { number: "ORD-9005", method: "CARD", refund: "full" },
  ];
  for (const d of demo) {
    const order = await prisma.order.findUnique({ where: { number: d.number }, select: { id: true, customerId: true, providerId: true, total: true } });
    if (!order || (await prisma.payment.count({ where: { orderId: order.id } }))) continue;
    await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.create({ data: { orderId: order.id, customerId: order.customerId, providerId: order.providerId, method: d.method, gateway: "sandbox", currency, amount: order.total } });
      await recognizePayment(tx, payment.id, { gatewayRef: `SEED-${d.number}`, fee: 0 });
      const paid = await tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
      if (d.refund === "pending-partial") {
        await createRefundRow(tx, paid, { amountCents: Math.floor(refundableCents(paid) / 2), reason: "<p>Part of the work was not finished.</p>", byId: order.customerId, byRole: "CUSTOMER" });
      } else if (d.refund === "full") {
        // the cancellation already queued a refund request: process it
        const refund = await tx.refund.findFirstOrThrow({ where: { paymentId: payment.id, status: "REQUESTED" } });
        const transactionId = await applyRefund(tx, payment.id, refund.id, refundableCents(paid));
        await tx.refund.update({ where: { id: refund.id }, data: { status: "PROCESSED", processedAt: new Date(), decidedAt: new Date(), decisionNote: "Seeded demo refund", gatewayRef: `SEED-RF-${d.number}`, ledgerTransactionId: transactionId } });
      }
    });
  }
};
