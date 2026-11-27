import type { Prisma } from "../../generated/prisma/client.js";
import type { OrderStatus } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { getSetting } from "../platform/platform.service.js";
import { orderInclude, scheduledRange, toOrderDto } from "./order.shared.js";

export const ORDER_STATUSES = ["PENDING", "CONFIRMED", "IN_PROGRESS", "COMPLETED", "CANCELLED", "NO_SHOW"] as const;
export const ORDER_SORTS = ["newest", "oldest", "scheduled_asc", "scheduled_desc", "total_desc", "total_asc"] as const;

export interface OrderListQuery {
  page?: string; limit?: string; search?: string; status?: OrderStatus[]; sort: (typeof ORDER_SORTS)[number];
  from?: string; to?: string; paymentStatus?: Prisma.OrderWhereInput["paymentStatus"];
  providerId?: string; customerId?: string; serviceId?: string;
}
/** Who is asking decides what the free-text search may match. */
export type SearchScope = "customer" | "provider" | "admin";

const ORDER_BY: Record<OrderListQuery["sort"], Prisma.OrderOrderByWithRelationInput[]> = {
  newest: [{ createdAt: "desc" }, { id: "asc" }],
  oldest: [{ createdAt: "asc" }, { id: "asc" }],
  scheduled_asc: [{ scheduledAt: { sort: "asc", nulls: "last" } }, { id: "asc" }],
  scheduled_desc: [{ scheduledAt: { sort: "desc", nulls: "last" } }, { id: "asc" }],
  total_desc: [{ total: "desc" }, { id: "asc" }],
  total_asc: [{ total: "asc" }, { id: "asc" }],
};

const searchWhere = (search: string, scope: SearchScope): Prisma.OrderWhereInput => {
  const c = { contains: search, mode: "insensitive" as const };
  const service: Prisma.OrderWhereInput = { service: { title: c } };
  const number: Prisma.OrderWhereInput = { number: c };
  const customer: Prisma.OrderWhereInput = { customer: { OR: [{ name: c }, { email: c }] } };
  const provider: Prisma.OrderWhereInput = { provider: { OR: [{ name: c }, { businessProfile: { is: { businessName: c } } }] } };
  return { OR: scope === "customer" ? [number, service, provider] : scope === "provider" ? [number, service, customer] : [number, service, customer, provider] };
};

/**
 * One list for all three apps. `base` is the visibility rule (own orders / own provider orders / everything) and is
 * always ANDed in. `meta.counts` is the number of orders per status for every OTHER active filter (powers the tabs).
 */
export const listOrders = async (base: Prisma.OrderWhereInput, q: OrderListQuery, scope: SearchScope) => {
  const { timezone } = await getSetting("general");
  const pagination = getPagination(q);
  const range = scheduledRange(timezone, q.from, q.to);
  const filters: Prisma.OrderWhereInput[] = [base];
  if (q.search) filters.push(searchWhere(q.search, scope));
  if (range) filters.push({ scheduledAt: range });
  if (q.paymentStatus) filters.push({ paymentStatus: q.paymentStatus });
  if (q.providerId) filters.push({ providerId: q.providerId });
  if (q.customerId) filters.push({ customerId: q.customerId });
  if (q.serviceId) filters.push({ serviceId: q.serviceId });
  const where: Prisma.OrderWhereInput = { AND: [...filters, ...(q.status?.length ? [{ status: { in: q.status } }] : [])] };

  const [rows, total, grouped] = await Promise.all([
    prisma.order.findMany({ where, include: orderInclude, orderBy: ORDER_BY[q.sort], skip: pagination.skip, take: pagination.take }),
    prisma.order.count({ where }),
    prisma.order.groupBy({ by: ["status"], where: { AND: filters }, _count: { _all: true } }),
  ]);
  const counts = Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0])) as Record<(typeof ORDER_STATUSES)[number], number>;
  for (const g of grouped) counts[g.status] = g._count._all;
  return { items: rows.map((r) => toOrderDto(r, timezone)), meta: { ...paginationMeta(pagination, total), counts } };
};
