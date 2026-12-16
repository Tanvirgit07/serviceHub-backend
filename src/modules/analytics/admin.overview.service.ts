import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import { getSetting } from "../platform/platform.service.js";
import { cached } from "./cache.js";
import { bucketKeySql, buildPeriod, pctChange, RANGE_LABEL, round1, round2, type Range } from "./period.js";

const n = (v: unknown) => Number(v ?? 0);

/** Net factor (0..1) after refunds on an order: 1 when unrefunded, 0 when fully refunded, proportional on partial refunds. */
const netFactorSql = (alias = "o") => Prisma.sql`CASE WHEN ${Prisma.raw(alias)}."paymentStatus" = 'REFUNDED' THEN 0 WHEN ${Prisma.raw(alias)}."total" > 0 THEN GREATEST(0, 1 - COALESCE((SELECT SUM(p."refundedAmount") FROM "Payment" p WHERE p."orderId" = ${Prisma.raw(alias)}."id"), 0) / ${Prisma.raw(alias)}."total") ELSE 1 END`;

/** Platform numbers for one window [from, to). Revenue = the commission + platform fee recognised on the orders (net of refunds). */
const windowStats = async (from: Date, to: Date) => {
  const nf = netFactorSql("o");
  const [o, customers, providers, active] = await Promise.all([
    prisma.$queryRaw<{ orders: bigint; completed: bigint; cancelled: bigint; gmv: Prisma.Decimal | null; revenue: Prisma.Decimal | null; aov: Prisma.Decimal | null }[]>`
      SELECT COUNT(*) AS orders, COUNT(*) FILTER (WHERE o."status" = 'COMPLETED') AS completed, COUNT(*) FILTER (WHERE o."status" = 'CANCELLED') AS cancelled,
             SUM(o."total" * (${nf})) FILTER (WHERE o."status" <> 'CANCELLED') AS gmv,
             SUM((COALESCE(o."commissionAmount", 0) + o."platformFee") * (${nf})) FILTER (WHERE o."commissionAmount" IS NOT NULL) AS revenue,
             AVG(o."total") FILTER (WHERE o."status" <> 'CANCELLED' AND o."paymentStatus" <> 'REFUNDED') AS aov
      FROM "Order" o WHERE o."createdAt" >= ${from} AND o."createdAt" < ${to}`,
    prisma.account.count({ where: { role: "CUSTOMER", deletedAt: null, createdAt: { gte: from, lt: to } } }),
    prisma.account.count({ where: { role: "PROVIDER", deletedAt: null, createdAt: { gte: from, lt: to } } }),
    prisma.$queryRaw<{ c: bigint }[]>`SELECT COUNT(DISTINCT "providerId") AS c FROM "Order" WHERE "createdAt" >= ${from} AND "createdAt" < ${to} AND "status" <> 'CANCELLED'`,
  ]);
  const r = o[0]!;
  return {
    orders: n(r.orders), completed: n(r.completed), cancelled: n(r.cancelled), gmv: round2(n(r.gmv)), revenue: round2(n(r.revenue)), aov: round2(n(r.aov)),
    newCustomers: customers, newProviders: providers, activeProviders: n(active[0]?.c), completionRate: n(r.orders) ? round1((n(r.completed) / n(r.orders)) * 100) : 0,
  };
};

/** Things waiting for a person — every count links to the page where it is handled. */
export const needsAttention = async () => {
  const now = new Date();
  const [verifications, services, categoryRequests, tickets, ticketsOverdue, disputes, disputesOverdue, refunds, payouts, reviewsFlagged, reviewReports, invoices] = await Promise.all([
    prisma.businessProfile.count({ where: { status: "PENDING", documents: { some: {} } } }),
    prisma.service.count({ where: { status: "PENDING_APPROVAL", deletedAt: null } }),
    prisma.categoryRequest.count({ where: { status: "PENDING" } }),
    prisma.ticket.count({ where: { status: { in: ["OPEN", "IN_REVIEW"] } } }),
    prisma.ticket.count({ where: { status: "OPEN", firstResponseAt: null, slaDueAt: { lt: now } } }),
    prisma.dispute.count({ where: { status: { in: ["OPEN", "UNDER_REVIEW", "ESCALATED"] } } }),
    prisma.dispute.count({ where: { status: { in: ["OPEN", "UNDER_REVIEW", "ESCALATED"] }, slaDueAt: { lt: now } } }),
    prisma.refund.count({ where: { status: "REQUESTED" } }),
    prisma.payout.count({ where: { status: { in: ["REQUESTED", "APPROVED"] } } }),
    prisma.review.count({ where: { status: "FLAGGED", deletedAt: null } }),
    prisma.reviewReport.count({ where: { status: "OPEN" } }),
    prisma.subscriptionInvoice.count({ where: { status: "PENDING" } }),
  ]);
  const items = [
    { key: "verifications", label: "Businesses waiting for verification", count: verifications, href: "/verifications", module: "Businesses" },
    { key: "services", label: "Services waiting for approval", count: services, href: "/moderation", module: "Services" },
    { key: "categoryRequests", label: "Category requests", count: categoryRequests, href: "/categories", module: "Services" },
    { key: "tickets", label: "Open support tickets", count: tickets, href: "/support", module: "Support", urgent: ticketsOverdue, urgentLabel: "past SLA" },
    { key: "disputes", label: "Open disputes", count: disputes, href: "/disputes", module: "Disputes", urgent: disputesOverdue, urgentLabel: "past SLA" },
    { key: "refunds", label: "Refund requests", count: refunds, href: "/refunds", module: "Payments" },
    { key: "payouts", label: "Payouts to process", count: payouts, href: "/payouts", module: "Payments" },
    { key: "reviews", label: "Reviews to moderate", count: reviewsFlagged + reviewReports, href: "/reviews", module: "Reviews" },
    { key: "invoices", label: "Subscription payments to confirm", count: invoices, href: "/subscriptions", module: "Payments" },
  ];
  return items;
};

/** `GET /admin/overview?range=` */
const get = (range: Range, opts: { finance: boolean; modules: string[] | "all" }) => cached(`overview:${range}:${opts.finance}:${Array.isArray(opts.modules) ? opts.modules.join(",") : "all"}`, 60_000, async () => {
  const p = await buildPeriod(range);
  const { currency } = await getSetting("general");
  const tz = p.timezone;
  const nf = netFactorSql("o");
  const [cur, prev, ordersTrend, customersTrend, topProviders, topCategories, rating, attention, totals] = await Promise.all([
    windowStats(p.from, p.to), windowStats(p.prevFrom, p.prevTo),
    prisma.$queryRaw<{ k: string; orders: bigint; gmv: Prisma.Decimal | null; revenue: Prisma.Decimal | null }[]>`
      SELECT ${bucketKeySql('o."createdAt"', p.unit, tz)} AS k, COUNT(*) AS orders,
             SUM(o."total" * (${nf})) FILTER (WHERE o."status" <> 'CANCELLED') AS gmv,
             SUM((COALESCE(o."commissionAmount", 0) + o."platformFee") * (${nf})) FILTER (WHERE o."commissionAmount" IS NOT NULL) AS revenue
      FROM "Order" o WHERE o."createdAt" >= ${p.from} AND o."createdAt" < ${p.to} GROUP BY 1`,
    prisma.$queryRaw<{ k: string; c: bigint }[]>`SELECT ${bucketKeySql('"createdAt"', p.unit, tz)} AS k, COUNT(*) AS c FROM "Account" WHERE "role" = 'CUSTOMER' AND "deletedAt" IS NULL AND "createdAt" >= ${p.from} AND "createdAt" < ${p.to} GROUP BY 1`,
    prisma.$queryRaw<{ id: string; name: string; orders: bigint; gmv: Prisma.Decimal | null }[]>`
      SELECT a."id", COALESCE(b."businessName", a."name") AS name, COUNT(*) AS orders, SUM(o."total" * (${nf})) AS gmv FROM "Order" o JOIN "Account" a ON a."id" = o."providerId" LEFT JOIN "BusinessProfile" b ON b."accountId" = a."id"
      WHERE o."createdAt" >= ${p.from} AND o."createdAt" < ${p.to} AND o."status" <> 'CANCELLED' GROUP BY a."id", b."businessName", a."name" ORDER BY gmv DESC NULLS LAST LIMIT 5`,
    prisma.$queryRaw<{ id: string | null; name: string | null; orders: bigint; gmv: Prisma.Decimal | null }[]>`
      SELECT c."id", c."name", COUNT(*) AS orders, SUM(o."total" * (${nf})) AS gmv FROM "Order" o JOIN "Service" s ON s."id" = o."serviceId" LEFT JOIN "Category" c ON c."id" = s."categoryId"
      WHERE o."createdAt" >= ${p.from} AND o."createdAt" < ${p.to} AND o."status" <> 'CANCELLED' GROUP BY c."id", c."name" ORDER BY gmv DESC NULLS LAST LIMIT 6`,
    prisma.review.aggregate({ where: { status: "VISIBLE", deletedAt: null }, _avg: { rating: true }, _count: { _all: true } }),
    needsAttention(),
    Promise.all([prisma.account.count({ where: { role: "CUSTOMER", deletedAt: null } }), prisma.account.count({ where: { role: "PROVIDER", deletedAt: null } }), prisma.businessProfile.count({ where: { status: "VERIFIED" } }), prisma.service.count({ where: { status: "PUBLISHED", deletedAt: null } })]),
  ]);
  const om = new Map(ordersTrend.map((r) => [r.k, r])); const cm = new Map(customersTrend.map((r) => [r.k, n(r.c)]));
  const fin = opts.finance;
  const allowed = (m: string) => opts.modules === "all" || opts.modules.includes(m);
  return {
    range, label: RANGE_LABEL[range], currency, timezone: tz, unit: p.unit,
    kpis: {
      orders: cur.orders, ordersDelta: pctChange(cur.orders, prev.orders),
      gmv: fin ? cur.gmv : null, gmvDelta: fin ? pctChange(cur.gmv, prev.gmv) : null,
      revenue: fin ? cur.revenue : null, revenueDelta: fin ? pctChange(cur.revenue, prev.revenue) : null,
      aov: fin ? cur.aov : null,
      newCustomers: cur.newCustomers, newCustomersDelta: pctChange(cur.newCustomers, prev.newCustomers), newProviders: cur.newProviders, newProvidersDelta: pctChange(cur.newProviders, prev.newProviders),
      activeProviders: cur.activeProviders, completionRate: cur.completionRate, cancelled: cur.cancelled,
      rating: round2(rating._avg.rating ?? 0), ratingCount: rating._count._all,
    },
    totals: { customers: totals[0], providers: totals[1], verifiedBusinesses: totals[2], publishedServices: totals[3] },
    trend: p.buckets.map((b) => ({ key: b.key, label: b.label, orders: n(om.get(b.key)?.orders), gmv: fin ? round2(n(om.get(b.key)?.gmv)) : null, revenue: fin ? round2(n(om.get(b.key)?.revenue)) : null, newCustomers: cm.get(b.key) ?? 0 })),
    topProviders: fin ? topProviders.map((r) => ({ id: r.id, name: r.name, orders: n(r.orders), gmv: round2(n(r.gmv)) })) : [],
    topCategories: topCategories.map((r) => ({ id: r.id, name: r.name ?? "Uncategorised", orders: n(r.orders), ...(fin ? { gmv: round2(n(r.gmv)) } : {}) })),
    needsAttention: attention.filter((a) => allowed(a.module)).map(({ module: _m, ...rest }) => { void _m; return rest; }),
  };
});

export const adminOverviewService = { get };
