import { prisma } from "../../config/prisma.js";
import { notify, notifyAdmins } from "../notifications/notify.js";

const money = (v: unknown, currency: string) => `${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
const orderLabel = async (orderId: string) => {
  const o = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true, number: true, service: { select: { title: true } } } });
  return { id: o?.id ?? orderId, text: o ? `${o.service.title} (${o.number})` : "your order" };
};

/** After a gateway event was applied: online payment succeeded or failed. */
export const notifyPaymentEvent = async (paymentId: string, type: string): Promise<void> => {
  const p = await prisma.payment.findUnique({ where: { id: paymentId }, select: { orderId: true, customerId: true, providerId: true, amount: true, currency: true, number: true } });
  if (!p) return;
  const o = await orderLabel(p.orderId);
  if (type === "payment.succeeded") {
    await notify({ userId: p.customerId, type: "PAYMENT", event: "payment.paid", title: "Payment received", body: `${money(p.amount, p.currency)} for ${o.text}. Receipt ${p.number}.`, href: `/account/payments`, email: true });
    await notify({ userId: p.providerId, type: "PAYMENT", event: "payment.paid", title: "Customer paid online", body: `${money(p.amount, p.currency)} for ${o.text} has been received by ServiceHub.`, href: `/provider/p_transactions` });
  } else if (type === "payment.failed") {
    await notify({ userId: p.customerId, type: "PAYMENT", event: "payment.failed", title: "Payment failed", body: `We couldn't take the payment for ${o.text}. You can try again from your orders.`, href: `/account/my-orders/${o.id}`, email: true });
  }
};

export const notifyRefundRequested = async (refundId: string): Promise<void> => {
  const r = await prisma.refund.findUnique({ where: { id: refundId }, select: { number: true, orderId: true, amount: true, providerId: true, requestedByRole: true, payment: { select: { currency: true } } } });
  if (!r) return;
  const o = await orderLabel(r.orderId);
  await notifyAdmins("Payments", { type: "REFUND", event: "refund.requested", title: "Refund requested", body: `${r.number}: ${money(r.amount, r.payment.currency)} for ${o.text}.`, href: `/refunds` });
};

export const notifyRefundDecided = async (refundId: string, outcome: "PROCESSED" | "REJECTED"): Promise<void> => {
  const r = await prisma.refund.findUnique({ where: { id: refundId }, select: { number: true, orderId: true, amount: true, customerId: true, providerId: true, decisionNote: true, payment: { select: { currency: true } } } });
  if (!r) return;
  const o = await orderLabel(r.orderId);
  if (outcome === "PROCESSED") {
    await notify({ userId: r.customerId, type: "REFUND", event: "refund.processed", title: "Refund processed", body: `${money(r.amount, r.payment.currency)} for ${o.text} is on its way back to you.`, href: `/account/payments`, email: true });
    await notify({ userId: r.providerId, type: "REFUND", event: "refund.processed", title: "An order was refunded", body: `${money(r.amount, r.payment.currency)} for ${o.text} was refunded to the customer.`, href: `/provider/p_transactions` });
  } else {
    await notify({ userId: r.customerId, type: "REFUND", event: "refund.rejected", title: "Refund request declined", body: `${r.number} for ${o.text} was declined.${r.decisionNote ? ` ${r.decisionNote}` : ""}`, href: `/account/payments`, email: true });
  }
};

export const notifyPayoutRequested = async (payoutId: string): Promise<void> => {
  const p = await prisma.payout.findUnique({ where: { id: payoutId }, select: { number: true, amount: true, currency: true, provider: { select: { name: true, businessProfile: { select: { businessName: true } } } } } });
  if (!p) return;
  await notifyAdmins("Payments", { type: "PAYMENT", event: "payout.requested", title: "Payout requested", body: `${p.provider.businessProfile?.businessName ?? p.provider.name} asked for ${money(p.amount, p.currency)} (${p.number}).`, href: `/payouts` });
};

export const notifyPayoutDecided = async (payoutId: string, status: "APPROVED" | "REJECTED" | "PAID"): Promise<void> => {
  const p = await prisma.payout.findUnique({ where: { id: payoutId }, select: { number: true, amount: true, currency: true, providerId: true, decisionNote: true, reference: true } });
  if (!p) return;
  const base = { userId: p.providerId, type: "PAYMENT" as const, href: "/provider/p_payouts", email: true };
  if (status === "APPROVED") await notify({ ...base, event: "payout.approved", title: "Payout approved", body: `${p.number} (${money(p.amount, p.currency)}) was approved and will be sent soon.` });
  else if (status === "REJECTED") await notify({ ...base, event: "payout.rejected", title: "Payout rejected", body: `${p.number} (${money(p.amount, p.currency)}) was rejected.${p.decisionNote ? ` ${p.decisionNote}` : ""}` });
  else await notify({ ...base, event: "payout.paid", title: "Payout sent", body: `${p.number} (${money(p.amount, p.currency)}) has been paid${p.reference ? ` — reference ${p.reference}` : ""}.` });
};
