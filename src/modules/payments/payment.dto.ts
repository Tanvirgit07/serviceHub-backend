import type { Prisma } from "../../generated/prisma/client.js";
import { num } from "./money.js";

export const paymentInclude = {
  order: {
    select: {
      id: true, number: true, status: true, scheduledAt: true, slot: true, total: true,
      service: { select: { id: true, title: true } },
      provider: { select: { id: true, name: true, businessProfile: { select: { businessName: true } } } },
      customer: { select: { id: true, name: true, email: true } },
    },
  },
} satisfies Prisma.PaymentInclude;
export type PaymentRow = Prisma.PaymentGetPayload<{ include: typeof paymentInclude }>;

/** What the customer sees: no commission figures. */
export const toPaymentDto = (p: PaymentRow) => ({
  id: p.id,
  number: p.number,
  receiptNo: p.receiptNo,
  status: p.status,
  method: p.method,
  /** how the customer actually paid ("bKash", "Visa card ••••1111", "Bangla QR"); null for older payments / cash */
  channel: p.channel,
  amount: num(p.amount),
  currency: p.currency,
  refundedAmount: num(p.refundedAmount),
  refundable: ["PAID", "PARTIALLY_REFUNDED"].includes(p.status) ? Math.round((num(p.amount) - num(p.refundedAmount)) * 100) / 100 : 0,
  gateway: p.gateway,
  gatewayRef: p.gatewayRef,
  failureReason: p.failureReason,
  paidAt: p.paidAt,
  failedAt: p.failedAt,
  createdAt: p.createdAt,
  order: { id: p.order.id, number: p.order.number, status: p.order.status, scheduledAt: p.order.scheduledAt, slot: p.order.slot },
  service: p.order.service,
  provider: { id: p.order.provider.id, name: p.order.provider.businessProfile?.businessName ?? p.order.provider.name },
});

/** Admin view: the customer DTO + parties, gateway fee and the commission snapshot. */
export const toAdminPaymentDto = (p: PaymentRow) => ({
  ...toPaymentDto(p),
  customer: p.order.customer,
  gatewayFee: num(p.gatewayFee),
  breakdown: p.providerEarning === null ? null : {
    commissionRate: num(p.commissionRate), commission: num(p.commissionAmount), platformFee: num(p.platformFeeAmount), tax: num(p.taxAmount), providerEarning: num(p.providerEarning),
  },
  earningReleasedAt: p.earningReleasedAt,
});

export const toRefundDto = (r: Prisma.RefundGetPayload<object>) => ({
  id: r.id, number: r.number, paymentId: r.paymentId, orderId: r.orderId, amount: num(r.amount), reason: r.reason, status: r.status,
  requestedByRole: r.requestedByRole, decidedAt: r.decidedAt, decisionNote: r.decisionNote, processedAt: r.processedAt, createdAt: r.createdAt,
});
