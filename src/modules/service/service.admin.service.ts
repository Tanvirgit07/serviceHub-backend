import { notifyServiceDecision } from "./service.notify.js";
import type { Prisma } from "../../generated/prisma/client.js";
import type { ServiceFlagType, ServiceStatus } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";
import { detailInclude, toItemDto, toOwnerDto } from "./service.shared.js";
import type { AdminServiceQuery, ModerationQueueQuery } from "./service.validation.js";

/* --------------------------------- shapes --------------------------------- */
const adminInclude = {
  ...detailInclude,
  provider: { select: { id: true, name: true, email: true, phone: true, businessProfile: { select: { id: true, businessName: true, logoUrl: true, status: true, city: true, ratingAvg: true, ratingCount: true } } } },
  _count: { select: { orders: true, images: true } },
} satisfies Prisma.ServiceInclude;
type AdminRow = Prisma.ServiceGetPayload<{ include: typeof adminInclude }>;

const providerOf = (s: AdminRow) => ({
  id: s.provider.id, name: s.provider.name, email: s.provider.email, phone: s.provider.phone,
  businessId: s.provider.businessProfile?.id ?? null, businessName: s.provider.businessProfile?.businessName ?? null,
  businessStatus: s.provider.businessProfile?.status ?? null, verified: s.provider.businessProfile?.status === "VERIFIED",
});

/** Row of the admin table (and the moderation queue). */
const toAdminItem = (s: AdminRow) => ({
  ...toItemDto(s),
  status: s.status, flagType: s.flagType, flagReason: s.flagReason, imagesCount: s._count.images,
  provider: providerOf(s), submittedAt: s.submittedAt, updatedAt: s.updatedAt,
});

/* --------------------------- automatic moderation checks --------------------------- */
export interface ModerationCheck { key: "price" | "duplicate" | "images" | "description"; label: string }
/** A price is only judged against the category when at least this many published services exist to compare with. */
export const MIN_PRICE_PEERS = 3;
export const MIN_IMAGES = 2;
export const MIN_DESCRIPTION_CHARS = 40;

const median = (values: number[]) => {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
};
const words = (t: string) => new Set(t.toLowerCase().split(/[^a-z0-9ঀ-৿]+/).filter((w) => w.length > 2));
/** Two titles of the same provider in the same category that share almost all their words. */
const similar = (a: string, b: string) => {
  if (a.trim().toLowerCase() === b.trim().toLowerCase()) return true;
  const x = words(a); const y = words(b);
  if (!x.size || !y.size) return false;
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / new Set([...x, ...y]).size >= 0.6;
};
const money = (n: number) => `$${Math.round(n * 100) / 100}`;

type CheckRow = Pick<AdminRow, "id" | "title" | "description" | "price" | "categoryId" | "providerId"> & { _count: { images: number } };

/** Pure part of the checks (unit-testable): everything is passed in. */
export const runChecks = (row: CheckRow, peerPrices: number[], siblingTitles: string[]): ModerationCheck[] => {
  const out: ModerationCheck[] = [];
  const price = Number(row.price);
  if (peerPrices.length >= MIN_PRICE_PEERS) {
    const m = median(peerPrices);
    if (price > m * 2 || price < m * 0.4) out.push({ key: "price", label: `Price outlier (${money(price)} vs category median ${money(m)})` });
  }
  const dup = siblingTitles.find((t) => similar(row.title, t));
  if (dup) out.push({ key: "duplicate", label: `Similar to your other listing "${dup}" in the same category` });
  if (row._count.images < MIN_IMAGES) out.push({ key: "images", label: row._count.images === 0 ? "No images uploaded" : "Only 1 image uploaded" });
  if (stripHtml(row.description).length < MIN_DESCRIPTION_CHARS) out.push({ key: "description", label: `Short description (under ${MIN_DESCRIPTION_CHARS} characters)` });
  return out;
};

/** Loads the comparison data for a set of services in two queries, then runs the checks. */
const checksFor = async (rows: CheckRow[]): Promise<Map<string, ModerationCheck[]>> => {
  const categoryIds = [...new Set(rows.map((r) => r.categoryId).filter((c): c is string => !!c))];
  const providerIds = [...new Set(rows.map((r) => r.providerId))];
  const [peers, siblings] = await Promise.all([
    categoryIds.length ? prisma.service.findMany({ where: { categoryId: { in: categoryIds }, status: "PUBLISHED", deletedAt: null }, select: { id: true, categoryId: true, price: true } }) : [],
    categoryIds.length ? prisma.service.findMany({ where: { categoryId: { in: categoryIds }, providerId: { in: providerIds }, deletedAt: null }, select: { id: true, categoryId: true, providerId: true, title: true } }) : [],
  ]);
  return new Map(rows.map((r) => [r.id, runChecks(
    r,
    peers.filter((p) => p.categoryId === r.categoryId && p.id !== r.id).map((p) => Number(p.price)),
    siblings.filter((s) => s.categoryId === r.categoryId && s.providerId === r.providerId && s.id !== r.id).map((s) => s.title),
  )]));
};

/* ----------------------------------- reads ----------------------------------- */
const listWhere = (q: AdminServiceQuery): Prisma.ServiceWhereInput => ({
  deletedAt: null,
  ...(q.status ? { status: q.status } : {}),
  ...(q.categoryId ? { categoryId: q.categoryId } : {}),
  ...(q.providerId ? { providerId: q.providerId } : {}),
  ...(q.businessId ? { provider: { businessProfile: { is: { id: q.businessId } } } } : {}),
  ...(q.flagged === undefined ? {} : q.flagged ? { flagType: { not: null } } : { flagType: null }),
  ...(q.featured === undefined ? {} : { isFeatured: q.featured }),
  ...(q.search
    ? { OR: [
        { title: { contains: q.search, mode: "insensitive" as const } },
        { provider: { name: { contains: q.search, mode: "insensitive" as const } } },
        { provider: { businessProfile: { is: { businessName: { contains: q.search, mode: "insensitive" as const } } } } },
      ] }
    : {}),
});

const list = async (q: AdminServiceQuery) => {
  const pagination = getPagination(q);
  const where = listWhere(q);
  const [rows, total, counts] = await Promise.all([
    prisma.service.findMany({ where, include: adminInclude, orderBy: [{ [q.sortBy]: q.sortOrder }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.service.count({ where }),
    prisma.service.groupBy({ by: ["status"], where: { deletedAt: null }, _count: { _all: true } }),
  ]);
  return { items: rows.map(toAdminItem), meta: { ...paginationMeta(pagination, total), counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])) } };
};

const getRow = async (id: string) => {
  const s = await prisma.service.findFirst({ where: { id, deletedAt: null }, include: adminInclude });
  if (!s) throw new AppError("Service not found", 404);
  return s;
};

const toNoteDto = (n: { id: string; authorId: string | null; authorName: string; action: string; note: string; createdAt: Date }) => ({
  id: n.id, authorId: n.authorId, authorName: n.authorName, action: n.action, note: n.note, createdAt: n.createdAt,
});

const getById = async (id: string) => {
  const s = await getRow(id);
  const [notes, checks] = await Promise.all([
    prisma.moderationNote.findMany({ where: { serviceId: id }, orderBy: { createdAt: "desc" } }),
    checksFor([s]),
  ]);
  return { ...toOwnerDto(s), provider: providerOf(s), notes: notes.map(toNoteDto), checks: checks.get(id) ?? [] };
};

/** Pending services (oldest first) or reported/suspended ones, each with its automatic checks. */
const queue = async (q: ModerationQueueQuery) => {
  const pagination = getPagination(q);
  const status: ServiceStatus = q.tab === "pending" ? "PENDING_APPROVAL" : "SUSPENDED";
  const where: Prisma.ServiceWhereInput = { status, deletedAt: null };
  const orderBy: Prisma.ServiceOrderByWithRelationInput[] = q.tab === "pending"
    ? [{ submittedAt: { sort: "asc", nulls: "last" } }, { createAt: "asc" }, { id: "asc" }]
    : [{ updatedAt: "desc" }, { id: "asc" }];

  // filtering by "has automatic flags" needs the checks first, so that mode reads (up to) 500 candidates and pages in memory
  const onlyFlagged = q.flagged === true;
  const [rows, total, pending, reported] = await Promise.all([
    prisma.service.findMany({ where, include: adminInclude, orderBy, skip: onlyFlagged ? 0 : pagination.skip, take: onlyFlagged ? 500 : pagination.take }),
    prisma.service.count({ where }),
    prisma.service.count({ where: { status: "PENDING_APPROVAL", deletedAt: null } }),
    prisma.service.count({ where: { status: "SUSPENDED", deletedAt: null } }),
  ]);
  const checks = await checksFor(rows);
  let items = rows.map((s) => ({
    ...toAdminItem(s), description: s.description, duration: s.duration,
    images: s.images.map((i) => ({ id: i.id, url: i.url })), highlights: s.highlights.map((h) => ({ type: h.type, text: h.text })),
    checks: checks.get(s.id) ?? [], flagged: (checks.get(s.id) ?? []).length > 0,
  }));
  let count = total;
  if (onlyFlagged) {
    items = items.filter((i) => i.flagged);
    count = items.length;
    items = items.slice(pagination.skip, pagination.skip + pagination.take);
  }
  return { items, meta: { ...paginationMeta(pagination, count), counts: { pending, reported } } };
};

/* -------------------------- decisions (state machine) -------------------------- */
export type Decision = "approve" | "reject" | "request_changes" | "suspend" | "unpublish" | "reinstate";
interface Rule { from: ServiceStatus[]; to: ServiceStatus; flag: ServiceFlagType | null }
/** Every legal move. Anything not listed here is a 409. */
export const TRANSITIONS: Record<Decision, Rule> = {
  approve: { from: ["PENDING_APPROVAL"], to: "PUBLISHED", flag: null },
  reject: { from: ["PENDING_APPROVAL"], to: "DRAFT", flag: "REJECTED" },
  request_changes: { from: ["PENDING_APPROVAL"], to: "DRAFT", flag: "CHANGES_REQUESTED" },
  suspend: { from: ["PUBLISHED"], to: "SUSPENDED", flag: "SUSPENDED" },
  unpublish: { from: ["PUBLISHED"], to: "DRAFT", flag: "UNPUBLISHED" },
  reinstate: { from: ["SUSPENDED"], to: "PUBLISHED", flag: null },
};

interface Actor { id: string; name: string }

const decide = async (id: string, decision: Decision, actor: Actor, reason = "") => {
  const rule = TRANSITIONS[decision];
  const result = await prisma.$transaction(async (tx) => {
    const s = await tx.service.findFirst({ where: { id, deletedAt: null }, select: { id: true, title: true, status: true, isFeatured: true, providerId: true, provider: { select: { businessProfile: { select: { status: true } } } } } });
    if (!s) throw new AppError("Service not found", 404);
    if (!rule.from.includes(s.status)) throw new AppError(`You cannot ${decision.replace("_", " ")} a service that is ${s.status.toLowerCase().replace("_", " ")}.`, 409);
    if (decision === "approve" && s.provider.businessProfile?.status !== "VERIFIED") throw new AppError("The business is not verified, so its services cannot be published yet.", 409);

    // the status is part of the WHERE, so two admins deciding at once cannot both win
    const moved = await tx.service.updateMany({
      where: { id, status: s.status },
      data: { status: rule.to, flagType: rule.flag, flagReason: rule.flag ? (reason || null) : null, ...(rule.to === "PUBLISHED" ? {} : { isFeatured: false }) },
    });
    if (moved.count !== 1) throw new AppError("This service was just changed by someone else. Reload and try again.", 409);
    await tx.moderationNote.create({ data: { serviceId: id, authorId: actor.id, authorName: actor.name, action: decision, note: reason } });
    return { id, title: s.title, providerId: s.providerId, before: { status: s.status, isFeatured: s.isFeatured }, after: { status: rule.to, isFeatured: rule.to === "PUBLISHED" ? s.isFeatured : false } };
  });
  await notifyServiceDecision(decision, result.providerId, id, result.title, reason);
  return result;
};

/** Featuring is not a status change: only PUBLISHED services can be featured; omit `featured` to toggle. */
const feature = async (id: string, actor: Actor, featured?: boolean) => {
  return prisma.$transaction(async (tx) => {
    const s = await tx.service.findFirst({ where: { id, deletedAt: null }, select: { title: true, status: true, isFeatured: true } });
    if (!s) throw new AppError("Service not found", 404);
    if (s.status !== "PUBLISHED") throw new AppError("Only published services can be featured.", 409);
    const next = featured ?? !s.isFeatured;
    await tx.service.update({ where: { id }, data: { isFeatured: next } });
    await tx.moderationNote.create({ data: { serviceId: id, authorId: actor.id, authorName: actor.name, action: next ? "feature" : "unfeature", note: "" } });
    return { id, title: s.title, before: { isFeatured: s.isFeatured }, after: { isFeatured: next } };
  });
};

/* ----------------------------------- notes ----------------------------------- */
const listNotes = async (id: string) => {
  await getRow(id);
  return (await prisma.moderationNote.findMany({ where: { serviceId: id }, orderBy: { createdAt: "desc" } })).map(toNoteDto);
};
const addNote = async (id: string, actor: Actor, note: string) => {
  const s = await getRow(id);
  const created = await prisma.moderationNote.create({ data: { serviceId: id, authorId: actor.id, authorName: actor.name, action: "note", note } });
  return { note: toNoteDto(created), title: s.title };
};

export const adminServiceService = { list, getById, queue, decide, feature, listNotes, addNote };
