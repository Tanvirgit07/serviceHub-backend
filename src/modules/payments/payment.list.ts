import type { Prisma } from "../../generated/prisma/client.js";
import type { PaymentMethod, PaymentStatus } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { getSetting } from "../platform/platform.service.js";
import { scheduledRange } from "../orders/order.shared.js";
import { toCents } from "./money.js";
import { paymentInclude, toAdminPaymentDto, toPaymentDto } from "./payment.dto.js";

export const PAYMENT_STATUSES = ["PENDING", "PAID", "FAILED", "PARTIALLY_REFUNDED", "REFUNDED"] as const;
export const PAYMENT_SORTS = ["newest", "oldest", "amount_desc", "amount_asc"] as const;

export interface PaymentListQuery {
  page?: string; limit?: string; search?: string; status?: PaymentStatus[]; method?: PaymentMethod[]; sort: (typeof PAYMENT_SORTS)[number];
  from?: string; to?: string; providerId?: string; customerId?: string; orderId?: string;
}

const ORDER_BY: Record<PaymentListQuery["sort"], Prisma.PaymentOrderByWithRelationInput[]> = {
  newest: [{ createdAt: "desc" }, { id: "asc" }], oldest: [{ createdAt: "asc" }, { id: "asc" }],
  amount_desc: [{ amount: "desc" }, { id: "asc" }], amount_asc: [{ amount: "asc" }, { id: "asc" }],
};

export const paymentWhere = async (base: Prisma.PaymentWhereInput, q: PaymentListQuery, admin: boolean) => {
  const { timezone } = await getSetting("general");
  const range = scheduledRange(timezone, q.from, q.to) as Prisma.DateTimeFilter | undefined;
  const c = (search: string) => ({ contains: search, mode: "insensitive" as const });
  const filters: Prisma.PaymentWhereInput[] = [base];
  if (q.search) {
    const s = q.search;
    filters.push({ OR: [{ number: c(s) }, { receiptNo: c(s) }, { order: { number: c(s) } }, { order: { service: { title: c(s) } } },
      ...(admin ? [{ gatewayRef: c(s) }, { order: { customer: { OR: [{ name: c(s) }, { email: c(s) }] } } }, { order: { provider: { OR: [{ name: c(s) }, { businessProfile: { is: { businessName: c(s) } } }] } } }] : [])] });
  }
  if (range) filters.push({ createdAt: range });
  if (q.method?.length) filters.push({ method: { in: q.method } });
  if (q.providerId) filters.push({ providerId: q.providerId });
  if (q.customerId) filters.push({ customerId: q.customerId });
  if (q.orderId) filters.push({ orderId: q.orderId });
  return { filters, where: { AND: [...filters, ...(q.status?.length ? [{ status: { in: q.status } }] : [])] } as Prisma.PaymentWhereInput };
};

/** One list for customers and admins. `meta.counts` = rows per status for every OTHER active filter (powers the tabs). */
export const listPayments = async (base: Prisma.PaymentWhereInput, q: PaymentListQuery, admin: boolean) => {
  const pagination = getPagination(q);
  const { filters, where } = await paymentWhere(base, q, admin);
  const [rows, total, grouped, volume] = await Promise.all([
    prisma.payment.findMany({ where, include: paymentInclude, orderBy: ORDER_BY[q.sort], skip: pagination.skip, take: pagination.take }),
    prisma.payment.count({ where }),
    prisma.payment.groupBy({ by: ["status"], where: { AND: filters }, _count: { _all: true } }),
    prisma.payment.groupBy({ by: ["status"], where: { AND: filters }, _sum: { amount: true, refundedAmount: true } }),
  ]);
  const counts = Object.fromEntries(PAYMENT_STATUSES.map((s) => [s, 0])) as Record<(typeof PAYMENT_STATUSES)[number], number>;
  for (const g of grouped) if (g.status in counts) counts[g.status as keyof typeof counts] = g._count._all;
  const collected = volume.filter((v) => ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"].includes(v.status));
  const totals = {
    collected: collected.reduce((s, v) => s + toCents(v._sum.amount ?? 0), 0) / 100,
    refunded: collected.reduce((s, v) => s + toCents(v._sum.refundedAmount ?? 0), 0) / 100,
  };
  return { items: rows.map(admin ? toAdminPaymentDto : toPaymentDto), meta: { ...paginationMeta(pagination, total), counts, totals } };
};
