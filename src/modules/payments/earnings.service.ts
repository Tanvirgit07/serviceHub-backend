import { Prisma } from "../../generated/prisma/client.js";
import type { LedgerKind } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { getSetting } from "../platform/platform.service.js";
import { scheduledRange } from "../orders/order.shared.js";
import { num } from "./money.js";
import { availableToWithdraw } from "./payout.service.js";

/**
 * Provider dashboard numbers. Balances come from the ledger (what can really be withdrawn); lifetime / per-service /
 * monthly figures come from the payment snapshots (so cash jobs count too) net of refunds.
 *  available — withdrawable now (completed orders, after reserved payouts)   pending — paid online, order not COMPLETED yet
 *  reserved  — promised to payout requests still open                         owed — cash commission the provider owes (balance below zero)
 */
const earnings = async (providerId: string) => {
  const [{ currency, timezone }, cashRules, balance, lifetime, paidOut, byService, monthly] = await Promise.all([
    getSetting("general"),
    getSetting("cash"),
    availableToWithdraw(prisma, providerId),
    prisma.$queryRaw<{ orders: bigint; earned: Prisma.Decimal | null; commission: Prisma.Decimal | null; gross: Prisma.Decimal | null }[]>`
      SELECT COUNT(*) AS orders, SUM("providerEarning" * (1 - "refundedAmount" / "amount")) AS earned, SUM("commissionAmount" * (1 - "refundedAmount" / "amount")) AS commission, SUM("amount" - "refundedAmount") AS gross
      FROM "Payment" WHERE "providerId" = ${providerId} AND "status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')`,
    prisma.payout.aggregate({ where: { providerId, status: "PAID" }, _sum: { amount: true } }),
    prisma.$queryRaw<{ serviceId: string; title: string; orders: bigint; earned: Prisma.Decimal }[]>`
      SELECT s."id" AS "serviceId", s."title", COUNT(*) AS orders, SUM(p."providerEarning" * (1 - p."refundedAmount" / p."amount")) AS earned
      FROM "Payment" p JOIN "Order" o ON o."id" = p."orderId" JOIN "Service" s ON s."id" = o."serviceId"
      WHERE p."providerId" = ${providerId} AND p."status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')
      GROUP BY s."id", s."title" ORDER BY earned DESC LIMIT 20`,
    getSetting("general").then(({ timezone: tz }) => prisma.$queryRaw<{ month: string; orders: bigint; earned: Prisma.Decimal }[]>`
      SELECT to_char(p."paidAt" AT TIME ZONE ${tz}, 'YYYY-MM') AS month, COUNT(*) AS orders, SUM(p."providerEarning" * (1 - p."refundedAmount" / p."amount")) AS earned
      FROM "Payment" p
      WHERE p."providerId" = ${providerId} AND p."status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED') AND p."paidAt" >= now() - interval '12 months'
      GROUP BY 1 ORDER BY 1`),
  ]);
  const l = lifetime[0];
  const owed = Math.max(0, -balance.payable) / 100;
  return {
    currency, timezone,
    balance: { available: balance.available / 100, pending: balance.pending / 100, reserved: balance.reserved / 100, owed: Math.max(0, -balance.payable) / 100, ledger: balance.payable / 100 },
    /** cash jobs: what the provider owes from them and where new cash bookings stop (0 = no limit) */
    cash: { owed, limit: cashRules.maxProviderDue, paused: cashRules.maxProviderDue > 0 && owed >= cashRules.maxProviderDue },
    lifetime: { earned: num(l?.earned), commission: num(l?.commission), gross: num(l?.gross), orders: Number(l?.orders ?? 0), paidOut: num(paidOut._sum.amount) },
    byService: byService.map((s) => ({ serviceId: s.serviceId, title: s.title, orders: Number(s.orders), earned: Math.round(num(s.earned) * 100) / 100 })),
    monthly: monthly.map((m) => ({ month: m.month, orders: Number(m.orders), earned: Math.round(num(m.earned) * 100) / 100 })),
  };
};

/* ------------------------------------------------ transactions ------------------------------------------------ */
const TYPE: Record<LedgerKind, string> = { PAYMENT: "earning", EARNING_RELEASE: "release", CASH_SETTLEMENT: "cash_commission", REFUND: "refund", PAYOUT: "payout" };
export interface TransactionQuery { page?: string; limit?: string; kind?: LedgerKind[]; bucket?: "pending" | "available"; direction?: "CREDIT" | "DEBIT"; search?: string; from?: string; to?: string; sort: "newest" | "oldest" }

/**
 * The provider's movements on their two balances, straight from the ledger. `amount` is signed from the provider's point
 * of view (+ money owed to them, − money taken off). `bucket` says which balance moved: "pending" or "available".
 */
const transactions = async (providerId: string, q: TransactionQuery) => {
  const pagination = getPagination(q);
  const { timezone } = await getSetting("general");
  const range = scheduledRange(timezone, q.from, q.to) as Prisma.DateTimeFilter | undefined;
  const account = q.bucket === "pending" ? "PROVIDER_PENDING" as const : q.bucket === "available" ? "PROVIDER_PAYABLE" as const : undefined;
  let orderIds: string[] | undefined;
  if (q.search) orderIds = (await prisma.order.findMany({ where: { providerId, OR: [{ number: { contains: q.search, mode: "insensitive" } }, { service: { title: { contains: q.search, mode: "insensitive" } } }] }, select: { id: true }, take: 500 })).map((o) => o.id);
  const where: Prisma.LedgerEntryWhereInput = {
    providerId, account: account ?? { in: ["PROVIDER_PENDING", "PROVIDER_PAYABLE"] },
    ...(q.kind?.length ? { kind: { in: q.kind } } : {}), ...(q.direction ? { direction: q.direction } : {}), ...(range ? { createdAt: range } : {}),
    ...(orderIds ? { orderId: { in: orderIds } } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.ledgerEntry.findMany({ where, orderBy: [{ createdAt: q.sort === "oldest" ? "asc" : "desc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.ledgerEntry.count({ where }),
  ]);
  const ids = [...new Set(rows.map((r) => r.orderId).filter((i): i is string => !!i))];
  const orders = ids.length ? await prisma.order.findMany({ where: { id: { in: ids } }, select: { id: true, number: true, service: { select: { title: true } } } }) : [];
  const byId = new Map(orders.map((o) => [o.id, o]));
  const payouts = rows.some((r) => r.payoutId) ? await prisma.payout.findMany({ where: { id: { in: rows.map((r) => r.payoutId).filter((i): i is string => !!i) } }, select: { id: true, number: true } }) : [];
  const payoutNo = new Map(payouts.map((p) => [p.id, p.number]));
  return {
    items: rows.map((r) => ({
      id: r.id, transactionId: r.transactionId, type: TYPE[r.kind], kind: r.kind, bucket: r.account === "PROVIDER_PENDING" ? "pending" : "available",
      direction: r.direction, amount: (r.direction === "CREDIT" ? 1 : -1) * num(r.amount), currency: r.currency, description: r.description,
      order: r.orderId && byId.get(r.orderId) ? { id: r.orderId, number: byId.get(r.orderId)!.number, service: byId.get(r.orderId)!.service.title } : null,
      payoutNumber: r.payoutId ? payoutNo.get(r.payoutId) ?? null : null, createdAt: r.createdAt,
    })),
    meta: paginationMeta(pagination, total),
  };
};

export const earningsService = { earnings, transactions };
