import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import { toCsv } from "../../utils/csv.js";
import { getSetting } from "../platform/platform.service.js";
import { cached } from "./cache.js";
import { bucketKeySql, buildPeriod, RANGE_LABEL, round1, round2, type Range } from "./period.js";

export const REPORT_TYPES = ["revenue", "orders", "providers", "categories", "funnel"] as const;
export type ReportType = (typeof REPORT_TYPES)[number];
const n = (v: unknown) => Number(v ?? 0);

export interface Column { key: string; label: string; type: "text" | "number" | "money" | "percent" }
export interface Report { type: ReportType; title: string; range: Range; label: string; currency: string; generatedAt: Date; columns: Column[]; rows: Record<string, string | number>[]; summary: Record<string, string | number> }

const TITLE: Record<ReportType, string> = { revenue: "Revenue", orders: "Orders", providers: "Providers", categories: "Categories", funnel: "Marketplace funnel" };
const sum = (rows: Record<string, string | number>[], key: string) => round2(rows.reduce((t, r) => t + Number(r[key] ?? 0), 0));

const build = async (type: ReportType, range: Range): Promise<Omit<Report, "type" | "title" | "range" | "label" | "currency" | "generatedAt">> => {
  const p = await buildPeriod(range);
  const tz = p.timezone;
  if (type === "revenue") {
    const [orders, refunds, subs] = await Promise.all([
      prisma.$queryRaw<{ k: string; orders: bigint; gmv: Prisma.Decimal | null; commission: Prisma.Decimal | null; fees: Prisma.Decimal | null }[]>`
        SELECT ${bucketKeySql('"createdAt"', p.unit, tz)} AS k, COUNT(*) FILTER (WHERE "status" = 'COMPLETED') AS orders, SUM("total") FILTER (WHERE "status" <> 'CANCELLED') AS gmv,
               SUM("commissionAmount") AS commission, SUM("platformFee") FILTER (WHERE "commissionAmount" IS NOT NULL) AS fees
        FROM "Order" WHERE "createdAt" >= ${p.from} AND "createdAt" < ${p.to} GROUP BY 1`,
      prisma.$queryRaw<{ k: string; refunded: Prisma.Decimal | null }[]>`SELECT ${bucketKeySql('"processedAt"', p.unit, tz)} AS k, SUM("amount") AS refunded FROM "Refund" WHERE "status" = 'PROCESSED' AND "processedAt" >= ${p.from} AND "processedAt" < ${p.to} GROUP BY 1`,
      prisma.$queryRaw<{ k: string; revenue: Prisma.Decimal | null }[]>`SELECT ${bucketKeySql('"paidAt"', p.unit, tz)} AS k, SUM("amount") AS revenue FROM "SubscriptionInvoice" WHERE "status" = 'PAID' AND "paidAt" >= ${p.from} AND "paidAt" < ${p.to} GROUP BY 1`,
    ]);
    const o = new Map(orders.map((r) => [r.k, r])); const rf = new Map(refunds.map((r) => [r.k, n(r.refunded)])); const sb = new Map(subs.map((r) => [r.k, n(r.revenue)]));
    const rows = p.buckets.map((b) => {
      const r = o.get(b.key);
      const commission = round2(n(r?.commission) + n(r?.fees)); const subscriptions = round2(sb.get(b.key) ?? 0);
      return { period: b.label, orders: n(r?.orders), gmv: round2(n(r?.gmv)), commission, subscriptions, refunds: round2(rf.get(b.key) ?? 0), platformRevenue: round2(commission + subscriptions) };
    });
    return {
      columns: [{ key: "period", label: "Period", type: "text" }, { key: "orders", label: "Completed orders", type: "number" }, { key: "gmv", label: "Gross bookings", type: "money" }, { key: "commission", label: "Commission & fees", type: "money" }, { key: "subscriptions", label: "Subscriptions", type: "money" }, { key: "refunds", label: "Refunds paid", type: "money" }, { key: "platformRevenue", label: "Platform revenue", type: "money" }],
      rows, summary: { orders: sum(rows, "orders"), gmv: sum(rows, "gmv"), commission: sum(rows, "commission"), subscriptions: sum(rows, "subscriptions"), refunds: sum(rows, "refunds"), platformRevenue: sum(rows, "platformRevenue") },
    };
  }
  if (type === "orders") {
    const data = await prisma.$queryRaw<{ k: string; created: bigint; completed: bigint; cancelled: bigint; noshow: bigint; pending: bigint }[]>`
      SELECT ${bucketKeySql('"createdAt"', p.unit, tz)} AS k, COUNT(*) AS created, COUNT(*) FILTER (WHERE "status" = 'COMPLETED') AS completed, COUNT(*) FILTER (WHERE "status" = 'CANCELLED') AS cancelled,
             COUNT(*) FILTER (WHERE "status" = 'NO_SHOW') AS noshow, COUNT(*) FILTER (WHERE "status" = 'PENDING') AS pending
      FROM "Order" WHERE "createdAt" >= ${p.from} AND "createdAt" < ${p.to} GROUP BY 1`;
    const m = new Map(data.map((r) => [r.k, r]));
    const rows = p.buckets.map((b) => { const r = m.get(b.key); const created = n(r?.created); return { period: b.label, created, completed: n(r?.completed), cancelled: n(r?.cancelled), noShow: n(r?.noshow), pending: n(r?.pending), completionRate: created ? round1((n(r?.completed) / created) * 100) : 0 }; });
    const created = sum(rows, "created"); const completed = sum(rows, "completed");
    return {
      columns: [{ key: "period", label: "Period", type: "text" }, { key: "created", label: "Orders placed", type: "number" }, { key: "completed", label: "Completed", type: "number" }, { key: "cancelled", label: "Cancelled", type: "number" }, { key: "noShow", label: "No-shows", type: "number" }, { key: "pending", label: "Still pending", type: "number" }, { key: "completionRate", label: "Completion rate", type: "percent" }],
      rows, summary: { created, completed, cancelled: sum(rows, "cancelled"), noShow: sum(rows, "noShow"), completionRate: created ? round1((completed / created) * 100) : 0 },
    };
  }
  if (type === "providers") {
    const data = await prisma.$queryRaw<{ id: string; name: string; orders: bigint; completed: bigint; cancelled: bigint; gmv: Prisma.Decimal | null; commission: Prisma.Decimal | null; rating: Prisma.Decimal | null; reviews: bigint | null }[]>`
      SELECT a."id", COALESCE(b."businessName", a."name") AS name, COUNT(o."id") AS orders, COUNT(o."id") FILTER (WHERE o."status" = 'COMPLETED') AS completed, COUNT(o."id") FILTER (WHERE o."status" = 'CANCELLED') AS cancelled,
             SUM(o."total") FILTER (WHERE o."status" <> 'CANCELLED') AS gmv, SUM(o."commissionAmount") AS commission, b."ratingAvg" AS rating, b."ratingCount" AS reviews
      FROM "Order" o JOIN "Account" a ON a."id" = o."providerId" LEFT JOIN "BusinessProfile" b ON b."accountId" = a."id"
      WHERE o."createdAt" >= ${p.from} AND o."createdAt" < ${p.to} GROUP BY a."id", b."businessName", a."name", b."ratingAvg", b."ratingCount" ORDER BY gmv DESC NULLS LAST, orders DESC LIMIT 200`;
    const rows = data.map((r) => ({ provider: r.name, orders: n(r.orders), completed: n(r.completed), cancelled: n(r.cancelled), cancelRate: n(r.orders) ? round1((n(r.cancelled) / n(r.orders)) * 100) : 0, gmv: round2(n(r.gmv)), commission: round2(n(r.commission)), rating: round2(n(r.rating)), reviews: n(r.reviews) }));
    return {
      columns: [{ key: "provider", label: "Provider", type: "text" }, { key: "orders", label: "Orders", type: "number" }, { key: "completed", label: "Completed", type: "number" }, { key: "cancelled", label: "Cancelled", type: "number" }, { key: "cancelRate", label: "Cancel rate", type: "percent" }, { key: "gmv", label: "Gross bookings", type: "money" }, { key: "commission", label: "Commission", type: "money" }, { key: "rating", label: "Rating", type: "number" }, { key: "reviews", label: "Reviews", type: "number" }],
      rows, summary: { providers: rows.length, orders: sum(rows, "orders"), gmv: sum(rows, "gmv"), commission: sum(rows, "commission") },
    };
  }
  if (type === "categories") {
    const data = await prisma.$queryRaw<{ name: string | null; services: bigint; orders: bigint; gmv: Prisma.Decimal | null }[]>`
      SELECT c."name", COUNT(DISTINCT s."id") AS services, COUNT(o."id") AS orders, SUM(o."total") FILTER (WHERE o."status" <> 'CANCELLED') AS gmv
      FROM "Order" o JOIN "Service" s ON s."id" = o."serviceId" LEFT JOIN "Category" c ON c."id" = s."categoryId"
      WHERE o."createdAt" >= ${p.from} AND o."createdAt" < ${p.to} GROUP BY c."name" ORDER BY gmv DESC NULLS LAST`;
    const total = data.reduce((t, r) => t + n(r.gmv), 0);
    const rows = data.map((r) => ({ category: r.name ?? "Uncategorised", services: n(r.services), orders: n(r.orders), gmv: round2(n(r.gmv)), share: total ? round1((n(r.gmv) / total) * 100) : 0 }));
    return {
      columns: [{ key: "category", label: "Category", type: "text" }, { key: "services", label: "Services booked", type: "number" }, { key: "orders", label: "Orders", type: "number" }, { key: "gmv", label: "Gross bookings", type: "money" }, { key: "share", label: "Share of bookings", type: "percent" }],
      rows, summary: { categories: rows.length, orders: sum(rows, "orders"), gmv: sum(rows, "gmv") },
    };
  }
  const [views, inquiries, orders, completed, paid, reviewed] = await Promise.all([
    prisma.serviceView.count({ where: { createdAt: { gte: p.from, lt: p.to } } }),
    prisma.conversation.count({ where: { createdAt: { gte: p.from, lt: p.to } } }),
    prisma.order.count({ where: { createdAt: { gte: p.from, lt: p.to } } }),
    prisma.order.count({ where: { createdAt: { gte: p.from, lt: p.to }, status: "COMPLETED" } }),
    prisma.order.count({ where: { createdAt: { gte: p.from, lt: p.to }, paymentStatus: { in: ["PAID", "REFUNDED"] } } }),
    prisma.review.count({ where: { createdAt: { gte: p.from, lt: p.to }, deletedAt: null } }),
  ]);
  const stages = [["Service views", views], ["Provider inquiries (chats started)", inquiries], ["Bookings placed", orders], ["Bookings completed", completed], ["Bookings paid online", paid], ["Reviews written", reviewed]] as const;
  const top = views || orders || 1;
  const rows = stages.map(([stage, count]) => ({ stage, count, ofViews: views ? round1((count / views) * 100) : 0, ofBookings: orders ? round1((count / orders) * 100) : 0 }));
  void top;
  return {
    columns: [{ key: "stage", label: "Stage", type: "text" }, { key: "count", label: "Count", type: "number" }, { key: "ofViews", label: "% of views", type: "percent" }, { key: "ofBookings", label: "% of bookings", type: "percent" }],
    rows, summary: { viewToBooking: views ? round1((orders / views) * 100) : 0, bookingCompletion: orders ? round1((completed / orders) * 100) : 0 },
  };
};

const get = (type: ReportType, range: Range) => cached(`report:${type}:${range}`, 120_000, async (): Promise<Report> => {
  const [body, { currency }] = await Promise.all([build(type, range), getSetting("general")]);
  return { type, title: TITLE[type], range, label: RANGE_LABEL[range], currency, generatedAt: new Date(), ...body };
});

const toCsvText = (r: Report) => toCsv(r.columns.map((c) => c.label), r.rows.map((row) => r.columns.map((c) => row[c.key] ?? "")));

export const adminReportsService = { get, toCsvText, types: REPORT_TYPES };
