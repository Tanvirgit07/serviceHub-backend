import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";
import { getSetting } from "../platform/platform.service.js";
import { round2 } from "./period.js";

export const SEGMENTS = ["VIP", "REGULAR", "NEW", "AT_RISK", "LAPSED"] as const;
export type Segment = (typeof SEGMENTS)[number];
const n = (v: unknown) => Number(v ?? 0);
const plain = (v: string, max: number) => stripHtml(v).replace(/[<>]/g, "").trim().slice(0, max);

export const segmentRules = async () => {
  const c = await getSetting("crm");
  return [
    { segment: "LAPSED" as const, label: "Lapsed", rule: `No booking for more than ${c.lapsedDays} days` },
    { segment: "AT_RISK" as const, label: "At risk", rule: `No booking for more than ${c.atRiskDays} days` },
    { segment: "VIP" as const, label: "VIP", rule: `Lifetime spend of ${c.vipSpend} or more` },
    { segment: "NEW" as const, label: "New", rule: `One booking, made in the last ${c.newDays} days` },
    { segment: "REGULAR" as const, label: "Regular", rule: "Everyone else with bookings" },
  ];
};

/**
 * One row per customer of this provider with the numbers the CRM needs, and the segment — all computed in SQL.
 * Only bookings that were not cancelled count as "orders"; spend is what the customer paid for COMPLETED jobs.
 * Precedence: LAPSED > AT_RISK > VIP > NEW > REGULAR (a big spender who stopped booking is a risk first).
 */
const statsCte = async (providerId: string, now = new Date()) => {
  const c = await getSetting("crm");
  const day = 86_400_000;
  const lapsedBefore = new Date(now.getTime() - c.lapsedDays * day);
  const atRiskBefore = new Date(now.getTime() - c.atRiskDays * day);
  const newAfter = new Date(now.getTime() - c.newDays * day);
  return Prisma.sql`
    WITH stats AS (
      SELECT o."customerId" AS id,
             COUNT(*) FILTER (WHERE o."status" <> 'CANCELLED') AS orders,
             COUNT(*) FILTER (WHERE o."status" = 'COMPLETED') AS completed,
             COALESCE(SUM(o."total") FILTER (WHERE o."status" = 'COMPLETED'), 0) AS spent,
             MAX(o."createdAt") FILTER (WHERE o."status" <> 'CANCELLED') AS "lastOrderAt",
             MIN(o."createdAt") FILTER (WHERE o."status" <> 'CANCELLED') AS "firstOrderAt"
      FROM "Order" o WHERE o."providerId" = ${providerId} GROUP BY o."customerId" HAVING COUNT(*) FILTER (WHERE o."status" <> 'CANCELLED') > 0
    ), seg AS (
      SELECT s.*, CASE
        WHEN s."lastOrderAt" < ${lapsedBefore} THEN 'LAPSED'
        WHEN s."lastOrderAt" < ${atRiskBefore} THEN 'AT_RISK'
        WHEN s.spent >= ${c.vipSpend} THEN 'VIP'
        WHEN s.orders = 1 AND s."firstOrderAt" >= ${newAfter} THEN 'NEW'
        ELSE 'REGULAR' END AS segment
      FROM stats s
    )`;
};

interface Row { id: string; orders: bigint; completed: bigint; spent: Prisma.Decimal; lastOrderAt: Date; firstOrderAt: Date; segment: Segment; name: string; email: string; phone: string | null; avatarUrl: string | null; createdAt: Date }

const toCustomer = (r: Row, tags: string[] = []) => ({
  id: r.id, name: r.name, email: r.email, phone: r.phone, avatarUrl: r.avatarUrl, memberSince: r.createdAt,
  orders: n(r.orders), completed: n(r.completed), lifetimeValue: round2(n(r.spent)), averageOrder: n(r.completed) ? round2(n(r.spent) / n(r.completed)) : 0,
  firstOrderAt: r.firstOrderAt, lastOrderAt: r.lastOrderAt, segment: r.segment, tags,
});

const tagsFor = async (providerId: string, ids: string[]) => {
  const rows = ids.length ? await prisma.customerTag.findMany({ where: { providerId, customerId: { in: ids } }, orderBy: { tag: "asc" }, select: { customerId: true, tag: true } }) : [];
  const m = new Map<string, string[]>();
  for (const r of rows) m.set(r.customerId, [...(m.get(r.customerId) ?? []), r.tag]);
  return m;
};

export interface CustomerQuery { page?: string; limit?: string; search?: string; segment?: Segment; sort: "recent" | "value" | "orders" | "name" | "oldest"; tag?: string }
const ORDER: Record<CustomerQuery["sort"], Prisma.Sql> = {
  recent: Prisma.sql`ORDER BY "lastOrderAt" DESC, id`, oldest: Prisma.sql`ORDER BY "lastOrderAt" ASC, id`, value: Prisma.sql`ORDER BY spent DESC, id`, orders: Prisma.sql`ORDER BY orders DESC, id`, name: Prisma.sql`ORDER BY lower(a."name") ASC, id`,
};

/** GET /provider/customers */
const list = async (providerId: string, q: CustomerQuery) => {
  const pagination = getPagination(q);
  const cte = await statsCte(providerId);
  const search = q.search ? `%${q.search.replace(/[%_\\]/g, "\\$&")}%` : null;
  const filter = Prisma.sql`WHERE TRUE
    ${q.segment ? Prisma.sql`AND g.segment = ${q.segment}` : Prisma.empty}
    ${search ? Prisma.sql`AND (a."name" ILIKE ${search} OR a."email" ILIKE ${search} OR a."phone" ILIKE ${search})` : Prisma.empty}
    ${q.tag ? Prisma.sql`AND EXISTS (SELECT 1 FROM "CustomerTag" t WHERE t."providerId" = ${providerId} AND t."customerId" = g.id AND t."tag" = ${q.tag})` : Prisma.empty}`;
  const [rows, total, segs, totals] = await Promise.all([
    prisma.$queryRaw<Row[]>`${cte}
      SELECT g.*, a."name", a."email", a."phone", a."avatarUrl", a."createdAt" FROM seg g JOIN "Account" a ON a."id" = g.id ${filter} ${ORDER[q.sort]} LIMIT ${pagination.take} OFFSET ${pagination.skip}`,
    prisma.$queryRaw<{ c: bigint }[]>`${cte} SELECT COUNT(*) AS c FROM seg g JOIN "Account" a ON a."id" = g.id ${filter}`,
    prisma.$queryRaw<{ segment: Segment; c: bigint }[]>`${cte} SELECT segment, COUNT(*) AS c FROM seg GROUP BY segment`,
    prisma.$queryRaw<{ customers: bigint; revenue: Prisma.Decimal | null; orders: bigint }[]>`${cte} SELECT COUNT(*) AS customers, SUM(spent) AS revenue, SUM(orders) AS orders FROM seg`,
  ]);
  const tags = await tagsFor(providerId, rows.map((r) => r.id));
  const counts = Object.fromEntries(SEGMENTS.map((s) => [s, 0])) as Record<Segment, number>;
  for (const s of segs) counts[s.segment] = n(s.c);
  const t = totals[0]!;
  return {
    items: rows.map((r) => toCustomer(r, tags.get(r.id) ?? [])),
    meta: { ...paginationMeta(pagination, n(total[0]?.c)), counts, totals: { customers: n(t.customers), revenue: round2(n(t.revenue)), orders: n(t.orders), averageValue: n(t.customers) ? round2(n(t.revenue) / n(t.customers)) : 0 } },
  };
};

/** a customer of this provider (404 for anybody else — the same answer as for an id that does not exist) */
const customerRow = async (providerId: string, customerId: string): Promise<Row> => {
  const cte = await statsCte(providerId);
  const rows = await prisma.$queryRaw<Row[]>`${cte} SELECT g.*, a."name", a."email", a."phone", a."avatarUrl", a."createdAt" FROM seg g JOIN "Account" a ON a."id" = g.id WHERE g.id = ${customerId}`;
  if (!rows[0]) throw new AppError("Customer not found", 404);
  return rows[0];
};

const noteDto = (x: { id: string; text: string; createdAt: Date; updatedAt: Date }) => ({ id: x.id, text: x.text, createdAt: x.createdAt, updatedAt: x.updatedAt });
const followDto = (x: { id: string; customerId: string; dueAt: Date; note: string; status: "OPEN" | "DONE"; doneAt: Date | null; createdAt: Date }, now = Date.now()) => ({
  id: x.id, customerId: x.customerId, dueAt: x.dueAt, note: x.note, status: x.status, doneAt: x.doneAt, createdAt: x.createdAt, overdue: x.status === "OPEN" && x.dueAt.getTime() < now,
});

/** GET /provider/customers/:id */
const detail = async (providerId: string, customerId: string) => {
  const row = await customerRow(providerId, customerId);
  const [orders, notes, follows, tags] = await Promise.all([
    prisma.order.findMany({ where: { providerId, customerId }, orderBy: { createdAt: "desc" }, take: 50, select: { id: true, number: true, status: true, total: true, scheduledAt: true, createdAt: true, paymentStatus: true, service: { select: { id: true, title: true } } } }),
    prisma.customerNote.findMany({ where: { providerId, customerId }, orderBy: { createdAt: "desc" }, take: 100 }),
    prisma.followUp.findMany({ where: { providerId, customerId }, orderBy: [{ status: "asc" }, { dueAt: "asc" }], take: 100 }),
    tagsFor(providerId, [customerId]),
  ]);
  return {
    ...toCustomer(row, tags.get(customerId) ?? []),
    orderList: orders.map((o) => ({ id: o.id, number: o.number, status: o.status, total: n(o.total), scheduledAt: o.scheduledAt, createdAt: o.createdAt, paymentStatus: o.paymentStatus, service: o.service })),
    notes: notes.map(noteDto), followUps: follows.map((f) => followDto(f)),
  };
};

/** GET /provider/crm/segments — counts + the rules (so the UI never hard-codes the thresholds). */
const segments = async (providerId: string) => {
  const cte = await statsCte(providerId);
  const [rows, rules] = await Promise.all([prisma.$queryRaw<{ segment: Segment; c: bigint; v: Prisma.Decimal }[]>`${cte} SELECT segment, COUNT(*) AS c, COALESCE(SUM(spent), 0) AS v FROM seg GROUP BY segment`, segmentRules()]);
  const m = new Map(rows.map((r) => [r.segment, r]));
  return rules.map((r) => ({ ...r, customers: n(m.get(r.segment)?.c), lifetimeValue: round2(n(m.get(r.segment)?.v)) }));
};

/* -------------------------------------------------- notes / follow-ups / tags -------------------------------------------------- */
const assertCustomer = async (providerId: string, customerId: string) => { await customerRow(providerId, customerId); };

const addNote = async (providerId: string, customerId: string, text: string) => {
  await assertCustomer(providerId, customerId);
  const clean = plain(text, 2000);
  if (clean.length < 2) throw new AppError("Write the note first", 400);
  return noteDto(await prisma.customerNote.create({ data: { providerId, customerId, text: clean } }));
};
const listNotes = async (providerId: string, customerId: string) => { await assertCustomer(providerId, customerId); return (await prisma.customerNote.findMany({ where: { providerId, customerId }, orderBy: { createdAt: "desc" }, take: 200 })).map(noteDto); };
const deleteNote = async (providerId: string, id: string) => {
  const r = await prisma.customerNote.deleteMany({ where: { id, providerId } }); // ownership is part of the query
  if (r.count !== 1) throw new AppError("Note not found", 404);
};

const addFollowUp = async (providerId: string, customerId: string, input: { dueAt: Date; note: string }) => {
  await assertCustomer(providerId, customerId);
  const note = plain(input.note, 500);
  if (note.length < 2) throw new AppError("Say what the follow-up is about", 400);
  if (input.dueAt.getTime() < Date.now() - 86_400_000) throw new AppError("The follow-up date can't be in the past", 400);
  return followDto(await prisma.followUp.create({ data: { providerId, customerId, dueAt: input.dueAt, note } }));
};
const listFollowUps = async (providerId: string, customerId: string) => { await assertCustomer(providerId, customerId); return (await prisma.followUp.findMany({ where: { providerId, customerId }, orderBy: [{ status: "asc" }, { dueAt: "asc" }], take: 200 })).map((f) => followDto(f)); };
const updateFollowUp = async (providerId: string, id: string, input: { done?: boolean; dueAt?: Date; note?: string }) => {
  const f = await prisma.followUp.findFirst({ where: { id, providerId } });
  if (!f) throw new AppError("Follow-up not found", 404);
  const note = input.note === undefined ? undefined : plain(input.note, 500);
  if (note !== undefined && note.length < 2) throw new AppError("Say what the follow-up is about", 400);
  return followDto(await prisma.followUp.update({ where: { id }, data: { ...(note !== undefined ? { note } : {}), ...(input.dueAt ? { dueAt: input.dueAt } : {}), ...(input.done === undefined ? {} : input.done ? { status: "DONE", doneAt: new Date() } : { status: "OPEN", doneAt: null }) } }));
};
const deleteFollowUp = async (providerId: string, id: string) => {
  const r = await prisma.followUp.deleteMany({ where: { id, providerId } });
  if (r.count !== 1) throw new AppError("Follow-up not found", 404);
};
/** every open follow-up of this provider, soonest first (the "due now" panel) */
const dueFollowUps = async (providerId: string, q: { page?: string; limit?: string; status?: "OPEN" | "DONE" }) => {
  const pagination = getPagination(q);
  const where = { providerId, status: q.status ?? "OPEN" } as const;
  const [rows, total, overdue] = await Promise.all([
    prisma.followUp.findMany({ where, orderBy: [{ dueAt: "asc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.followUp.count({ where }),
    prisma.followUp.count({ where: { providerId, status: "OPEN", dueAt: { lt: new Date() } } }),
  ]);
  const names = await prisma.account.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.customerId))] } }, select: { id: true, name: true } });
  const nm = new Map(names.map((a) => [a.id, a.name]));
  return { items: rows.map((r) => ({ ...followDto(r), customerName: nm.get(r.customerId) ?? "Customer" })), meta: { ...paginationMeta(pagination, total), overdue } };
};

const setTags = async (providerId: string, customerId: string, tags: string[]) => {
  await assertCustomer(providerId, customerId);
  const clean = [...new Set(tags.map((t) => plain(t, 30).toLowerCase()).filter((t) => t.length >= 2))].slice(0, 12);
  await prisma.$transaction([
    prisma.customerTag.deleteMany({ where: { providerId, customerId, tag: { notIn: clean } } }),
    prisma.customerTag.createMany({ data: clean.map((tag) => ({ providerId, customerId, tag })), skipDuplicates: true }),
  ]);
  return { tags: [...clean].sort() };
};

export const crmService = { list, detail, segments, addNote, listNotes, deleteNote, addFollowUp, listFollowUps, updateFollowUp, deleteFollowUp, dueFollowUps, setTags };
