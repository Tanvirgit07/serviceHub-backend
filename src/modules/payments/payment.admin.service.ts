import type { Prisma } from "../../generated/prisma/client.js";
import type { LedgerAccount, LedgerDirection, LedgerKind } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { toCsv } from "../../utils/csv.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { getSetting } from "../platform/platform.service.js";
import { scheduledRange } from "../orders/order.shared.js";
import { integrityReport } from "./ledger.js";
import { num } from "./money.js";
import { paymentInclude, toAdminPaymentDto, toRefundDto } from "./payment.dto.js";
import { listPayments, paymentWhere, type PaymentListQuery } from "./payment.list.js";

const list = (q: PaymentListQuery) => listPayments({}, q, true);

const get = async (id: string) => {
  const row = await prisma.payment.findUnique({ where: { id }, include: { ...paymentInclude, refunds: { orderBy: { createdAt: "desc" } }, events: { orderBy: { receivedAt: "asc" }, select: { eventId: true, type: true, outcome: true, note: true, occurredAt: true, receivedAt: true } } } });
  if (!row) throw new AppError("Payment not found", 404);
  const ledger = await prisma.ledgerEntry.findMany({ where: { paymentId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  return { ...toAdminPaymentDto(row), refunds: row.refunds.map(toRefundDto), events: row.events, ledger: ledger.map(toLedgerDto) };
};

/** Same filters as the list, no paging (capped at 5000 rows). */
const exportCsv = async (q: PaymentListQuery) => {
  const { where } = await paymentWhere({}, q, true);
  const rows = await prisma.payment.findMany({ where, include: paymentInclude, orderBy: { createdAt: "desc" }, take: 5000 });
  const header = ["payment", "receipt", "order", "customer", "customerEmail", "provider", "method", "status", "currency", "amount", "refunded", "gatewayFee", "commission", "platformFee", "tax", "providerEarning", "gatewayRef", "paidAt", "createdAt"];
  return toCsv(header, rows.map((p) => [
    p.number, p.receiptNo, p.order.number, p.order.customer.name, p.order.customer.email, p.order.provider.businessProfile?.businessName ?? p.order.provider.name, p.method, p.status, p.currency,
    num(p.amount), num(p.refundedAmount), num(p.gatewayFee), p.commissionAmount === null ? "" : num(p.commissionAmount), p.platformFeeAmount === null ? "" : num(p.platformFeeAmount), p.taxAmount === null ? "" : num(p.taxAmount), p.providerEarning === null ? "" : num(p.providerEarning), p.gatewayRef, p.paidAt, p.createdAt,
  ]));
};

/* --------------------------------------------------- ledger --------------------------------------------------- */
const toLedgerDto = (e: Prisma.LedgerEntryGetPayload<object>) => ({
  id: e.id, transactionId: e.transactionId, kind: e.kind, account: e.account, direction: e.direction, amount: num(e.amount), currency: e.currency, description: e.description,
  paymentId: e.paymentId, orderId: e.orderId, refundId: e.refundId, payoutId: e.payoutId, providerId: e.providerId, createdAt: e.createdAt,
});

export interface LedgerQuery { page?: string; limit?: string; account?: LedgerAccount; kind?: LedgerKind; direction?: LedgerDirection; transactionId?: string; orderId?: string; paymentId?: string; providerId?: string; from?: string; to?: string; sort: "newest" | "oldest" }

/** Read-only. There is deliberately no write endpoint: the ledger only changes through business events. */
const ledger = async (q: LedgerQuery) => {
  const pagination = getPagination(q);
  const { timezone } = await getSetting("general");
  const range = scheduledRange(timezone, q.from, q.to) as Prisma.DateTimeFilter | undefined;
  const where: Prisma.LedgerEntryWhereInput = {
    ...(q.account ? { account: q.account } : {}), ...(q.kind ? { kind: q.kind } : {}), ...(q.direction ? { direction: q.direction } : {}), ...(q.transactionId ? { transactionId: q.transactionId } : {}),
    ...(q.orderId ? { orderId: q.orderId } : {}), ...(q.paymentId ? { paymentId: q.paymentId } : {}), ...(q.providerId ? { providerId: q.providerId } : {}), ...(range ? { createdAt: range } : {}),
  };
  const dir = q.sort === "oldest" ? "asc" : "desc";
  const [rows, total] = await Promise.all([
    prisma.ledgerEntry.findMany({ where, orderBy: [{ createdAt: dir }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.ledgerEntry.count({ where }),
  ]);
  return { items: rows.map(toLedgerDto), meta: paginationMeta(pagination, total) };
};

export const paymentAdminService = { list, get, exportCsv, ledger, integrity: integrityReport };
