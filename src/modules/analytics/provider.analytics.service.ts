import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import { getSetting } from "../platform/platform.service.js";
import { cached } from "./cache.js";
import { bucketKeySql, buildPeriod, pctChange, RANGE_LABEL, round1, round2, type Range } from "./period.js";

const n = (v: unknown) => Number(v ?? 0);
const WEEKDAYS = ["Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri"]; // the week as the dashboard shows it: Saturday first
const DOW_TO_INDEX = (dow: number) => (dow + 1) % 7; // Postgres DOW: 0 = Sunday

/** Net factor (0..1) after refunds on an order. */
const netFactorSql = (alias = "o") => Prisma.sql`CASE WHEN ${Prisma.raw(alias)}."paymentStatus" = 'REFUNDED' THEN 0 WHEN ${Prisma.raw(alias)}."total" > 0 THEN GREATEST(0, 1 - COALESCE((SELECT SUM(p."refundedAmount") FROM "Payment" p WHERE p."orderId" = ${Prisma.raw(alias)}."id"), 0) / ${Prisma.raw(alias)}."total") ELSE 1 END`;

/** Counts the funnel for one window [from, to). */
const windowStats = async (providerId: string, from: Date, to: Date) => {
  const nf = netFactorSql("o");
  const [views, inquiries, orders, completed, repeat] = await Promise.all([
    prisma.serviceView.count({ where: { providerId, createdAt: { gte: from, lt: to } } }),
    prisma.conversation.count({ where: { providerId, createdAt: { gte: from, lt: to } } }),
    prisma.$queryRaw<{ bookings: bigint; completed: bigint; aov: Prisma.Decimal | null }[]>`
      SELECT COUNT(*) AS bookings, COUNT(*) FILTER (WHERE "status" = 'COMPLETED') AS completed, AVG("amount") FILTER (WHERE "status" <> 'CANCELLED' AND "paymentStatus" <> 'REFUNDED') AS aov
      FROM "Order" WHERE "providerId" = ${providerId} AND "createdAt" >= ${from} AND "createdAt" < ${to}`,
    prisma.$queryRaw<{ revenue: Prisma.Decimal | null }[]>`
      SELECT SUM(o."amount" * (${nf})) AS revenue FROM "Order" o WHERE o."providerId" = ${providerId} AND o."status" = 'COMPLETED' AND o."completedAt" >= ${from} AND o."completedAt" < ${to}`,
    // customers who ordered in the window, and how many of them have ordered (not cancelled) at least twice, ever
    prisma.$queryRaw<{ customers: bigint; repeaters: bigint }[]>`
      WITH w AS (SELECT DISTINCT "customerId" FROM "Order" WHERE "providerId" = ${providerId} AND "status" <> 'CANCELLED' AND "createdAt" >= ${from} AND "createdAt" < ${to}),
           t AS (SELECT o."customerId", COUNT(*) AS c FROM "Order" o JOIN w ON w."customerId" = o."customerId" WHERE o."providerId" = ${providerId} AND o."status" <> 'CANCELLED' GROUP BY o."customerId")
      SELECT (SELECT COUNT(*) FROM w) AS customers, COUNT(*) FILTER (WHERE c >= 2) AS repeaters FROM t`,
  ]);
  const o = orders[0]!;
  const bookings = n(o.bookings);
  const customers = n(repeat[0]?.customers);
  return {
    views, inquiries, bookings, completed: n(o.completed), revenue: round2(n(completed[0]?.revenue)), aov: round2(n(o.aov)),
    conversion: views > 0 ? round1((bookings / views) * 100) : 0, repeat: customers > 0 ? Math.round((n(repeat[0]?.repeaters) / customers) * 100) : 0,
  };
};

/** `GET /provider/analytics?range=` — everything the Analytics page shows, from aggregates over this provider's own rows. */
const get = (providerId: string, range: Range) => cached(`analytics:${providerId}:${range}`, 60_000, async () => {
  const p = await buildPeriod(range);
  const { currency } = await getSetting("general");
  const tz = p.timezone;
  const [cur, prev, viewTrend, inqTrend, bookTrend, weekday, hour, topViews, topOrders, geo] = await Promise.all([
    windowStats(providerId, p.from, p.to), windowStats(providerId, p.prevFrom, p.prevTo),
    prisma.$queryRaw<{ k: string; v: bigint }[]>`SELECT ${bucketKeySql('"createdAt"', p.unit, tz)} AS k, COUNT(*) AS v FROM "ServiceView" WHERE "providerId" = ${providerId} AND "createdAt" >= ${p.from} AND "createdAt" < ${p.to} GROUP BY 1`,
    prisma.$queryRaw<{ k: string; v: bigint }[]>`SELECT ${bucketKeySql('"createdAt"', p.unit, tz)} AS k, COUNT(*) AS v FROM "Conversation" WHERE "providerId" = ${providerId} AND "createdAt" >= ${p.from} AND "createdAt" < ${p.to} GROUP BY 1`,
    prisma.$queryRaw<{ k: string; v: bigint }[]>`SELECT ${bucketKeySql('"createdAt"', p.unit, tz)} AS k, COUNT(*) AS v FROM "Order" WHERE "providerId" = ${providerId} AND "createdAt" >= ${p.from} AND "createdAt" < ${p.to} GROUP BY 1`,
    prisma.$queryRaw<{ d: number; v: bigint }[]>`SELECT EXTRACT(DOW FROM ("scheduledAt" AT TIME ZONE 'UTC') AT TIME ZONE ${tz})::int AS d, COUNT(*) AS v FROM "Order" WHERE "providerId" = ${providerId} AND "status" <> 'CANCELLED' AND "scheduledAt" IS NOT NULL AND "createdAt" >= ${p.from} AND "createdAt" < ${p.to} GROUP BY 1`,
    prisma.$queryRaw<{ h: number; v: bigint }[]>`SELECT EXTRACT(HOUR FROM ("scheduledAt" AT TIME ZONE 'UTC') AT TIME ZONE ${tz})::int AS h, COUNT(*) AS v FROM "Order" WHERE "providerId" = ${providerId} AND "status" <> 'CANCELLED' AND "scheduledAt" IS NOT NULL AND "createdAt" >= ${p.from} AND "createdAt" < ${p.to} GROUP BY 1`,
    prisma.$queryRaw<{ id: string; v: bigint }[]>`SELECT "serviceId" AS id, COUNT(*) AS v FROM "ServiceView" WHERE "providerId" = ${providerId} AND "createdAt" >= ${p.from} AND "createdAt" < ${p.to} GROUP BY 1`,
    prisma.$queryRaw<{ id: string; title: string; bookings: bigint; revenue: Prisma.Decimal | null }[]>`
      SELECT s."id", s."title", COUNT(o."id") FILTER (WHERE o."createdAt" >= ${p.from} AND o."createdAt" < ${p.to}) AS bookings,
             SUM(o."amount" * (${netFactorSql("o")})) FILTER (WHERE o."status" = 'COMPLETED' AND o."completedAt" >= ${p.from} AND o."completedAt" < ${p.to}) AS revenue
      FROM "Service" s LEFT JOIN "Order" o ON o."serviceId" = s."id" WHERE s."providerId" = ${providerId} AND s."deletedAt" IS NULL GROUP BY s."id", s."title"`,
    prisma.$queryRaw<{ area: string | null; v: bigint }[]>`
      SELECT COALESCE(NULLIF(TRIM("addressSnapshot"->>'area'), ''), NULLIF(TRIM("addressSnapshot"->>'city'), '')) AS area, COUNT(*) AS v FROM "Order"
      WHERE "providerId" = ${providerId} AND "status" <> 'CANCELLED' AND "createdAt" >= ${p.from} AND "createdAt" < ${p.to} GROUP BY 1`,
  ]);

  const by = (rows: { k: string; v: bigint }[]) => new Map(rows.map((r) => [r.k, n(r.v)]));
  const vm = by(viewTrend); const im = by(inqTrend); const bm = by(bookTrend);
  const trend = p.buckets.map((b) => ({ key: b.key, label: b.label, views: vm.get(b.key) ?? 0, inquiries: im.get(b.key) ?? 0, bookings: bm.get(b.key) ?? 0 }));

  const wd = new Array(7).fill(0) as number[];
  for (const r of weekday) wd[DOW_TO_INDEX(r.d)] = n(r.v);
  const hm = new Map(hour.map((r) => [r.h, n(r.v)]));
  const hours = Array.from({ length: 12 }, (_, i) => i + 8); // 8am – 7pm is where bookings happen; anything outside is added to the nearest end
  const hourRows = hours.map((h) => ({ label: `${h > 12 ? h - 12 : h}${h >= 12 ? "pm" : "am"}`, bookings: (hm.get(h) ?? 0) + (h === 8 ? [...hm].filter(([k]) => k < 8).reduce((t, [, v]) => t + v, 0) : 0) + (h === 19 ? [...hm].filter(([k]) => k > 19).reduce((t, [, v]) => t + v, 0) : 0) }));

  const viewsBy = new Map(topViews.map((r) => [r.id, n(r.v)]));
  const topServices = topOrders.map((s) => {
    const views = viewsBy.get(s.id) ?? 0; const bookings = n(s.bookings);
    return { id: s.id, title: s.title, views, bookings, conversion: views > 0 ? round1((bookings / views) * 100) : 0, revenue: round2(n(s.revenue)) };
  }).filter((s) => s.views > 0 || s.bookings > 0 || s.revenue > 0).sort((a, b) => b.revenue - a.revenue || b.bookings - a.bookings).slice(0, 6);

  const totalGeo = geo.reduce((t, r) => t + n(r.v), 0);
  const sorted = geo.map((r) => ({ area: r.area ?? "Unknown", count: n(r.v) })).sort((a, b) => b.count - a.count);
  const head = sorted.slice(0, 6); const rest = sorted.slice(6).reduce((t, r) => t + r.count, 0);
  const geography = [...head, ...(rest ? [{ area: "Other", count: rest }] : [])].map((g) => ({ area: g.area, count: g.count, pct: totalGeo ? round1((g.count / totalGeo) * 100) : 0 }));

  return {
    range, label: RANGE_LABEL[range], currency, timezone: tz, unit: p.unit, from: p.from, to: p.to,
    kpis: {
      views: cur.views, inquiries: cur.inquiries, bookings: cur.bookings, completed: cur.completed, revenue: cur.revenue, conversion: cur.conversion, repeat: cur.repeat, aov: cur.aov,
      viewsDelta: pctChange(cur.views, prev.views), conversionDelta: round1(cur.conversion - prev.conversion), repeatDelta: cur.repeat - prev.repeat, aovDelta: pctChange(cur.aov, prev.aov), revenueDelta: pctChange(cur.revenue, prev.revenue), bookingsDelta: pctChange(cur.bookings, prev.bookings),
    },
    trend,
    funnel: [
      { stage: "Service views", value: cur.views }, { stage: "Customer inquiries", value: cur.inquiries }, { stage: "Bookings made", value: cur.bookings }, { stage: "Completed jobs", value: cur.completed },
    ],
    weekday: WEEKDAYS.map((label, i) => ({ label, bookings: wd[i]! })), hour: hourRows, topServices, geography,
  };
});

export const providerAnalyticsService = { get };
