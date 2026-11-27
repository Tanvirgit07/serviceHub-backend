import { notifyBusinessDecision } from "./business.notify.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { addEvent, SUBMITTED_EVENT, toDocumentDto, toEventDto } from "./business.service.js";
import type { AdminBusinessQuery, VerificationQuery } from "./business.validation.js";

type Status = "PENDING" | "VERIFIED" | "REJECTED" | "SUSPENDED";

const listInclude = {
  account: { select: { id: true, name: true, email: true, phone: true, avatarUrl: true, _count: { select: { services: { where: { deletedAt: null } } } } } },
  category: { select: { id: true, name: true, slug: true } },
  _count: { select: { documents: true, staff: true } },
} satisfies Prisma.BusinessProfileInclude;
type ListRow = Prisma.BusinessProfileGetPayload<{ include: typeof listInclude }>;

const toListDto = (b: ListRow) => ({
  id: b.id, businessType: b.businessType, businessName: b.businessName, status: b.status, city: b.city, address: b.address, phone: b.phone, logoUrl: b.logoUrl,
  nidNumber: b.nidNumber, tradeLicenseNumber: b.tradeLicenseNumber,
  category: b.category, employees: b.employees, verifiedAt: b.verifiedAt, createdAt: b.createAt,
  owner: { id: b.account.id, name: b.account.name, email: b.account.email, phone: b.account.phone, avatarUrl: b.account.avatarUrl },
  servicesCount: b.account._count.services, documentsCount: b._count.documents, staffCount: b._count.staff,
});

const whereFor = (q: Partial<AdminBusinessQuery>): Prisma.BusinessProfileWhereInput => ({
  ...(q.status ? { status: q.status } : {}),
  ...(q.categoryId ? { categoryId: q.categoryId } : {}),
  ...(q.city ? { city: { equals: q.city, mode: "insensitive" as const } } : {}),
  ...(q.search
    ? { OR: [
        { businessName: { contains: q.search, mode: "insensitive" as const } },
        { address: { contains: q.search, mode: "insensitive" as const } },
        { city: { contains: q.search, mode: "insensitive" as const } },
        { account: { name: { contains: q.search, mode: "insensitive" as const } } },
        { account: { email: { contains: q.search, mode: "insensitive" as const } } },
      ] }
    : {}),
});

const list = async (q: AdminBusinessQuery) => {
  const pagination = getPagination(q);
  const where = whereFor(q);
  const [rows, total] = await Promise.all([
    prisma.businessProfile.findMany({ where, include: listInclude, orderBy: [{ [q.sortBy]: q.sortOrder }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.businessProfile.count({ where }),
  ]);
  return { items: rows.map(toListDto), meta: paginationMeta(pagination, total) };
};

const detailInclude = {
  ...listInclude,
  documents: { orderBy: { uploadedAt: "desc" as const } },
  events: { orderBy: { createdAt: "desc" as const } },
} satisfies Prisma.BusinessProfileInclude;

const getById = async (id: string) => {
  const b = await prisma.businessProfile.findUnique({ where: { id }, include: detailInclude });
  if (!b) throw new AppError("Business not found", 404);

  const [services, orders] = await Promise.all([
    prisma.service.findMany({ where: { providerId: b.accountId, deletedAt: null }, orderBy: { createAt: "desc" }, take: 20, select: { id: true, title: true, price: true, availability: true, createAt: true } }),
    prisma.order.count({ where: { service: { providerId: b.accountId } } }),
  ]);
  return {
    ...toListDto(b),
    description: b.description ?? "", experienceYears: b.experienceYears, coverUrl: b.coverUrl, serviceAreas: b.serviceAreas, isAcceptingOrders: b.isAcceptingOrders,
    adminNote: b.adminNote, adminNoteUpdatedAt: b.adminNoteUpdatedAt,
    documents: b.documents.map(toDocumentDto), history: b.events.map(toEventDto),
    services: services.map((s) => ({ ...s, price: Number(s.price) })), ordersCount: orders,
  };
};

/** The verification queue: one row per business in the chosen state, with what a reviewer needs at a glance. */
const verifications = async (q: VerificationQuery) => {
  const pagination = getPagination(q);
  const where: Prisma.BusinessProfileWhereInput = { status: q.status };
  const [rows, total, counts] = await Promise.all([
    prisma.businessProfile.findMany({
      where, orderBy: { updateAt: "asc" }, skip: pagination.skip, take: pagination.take,
      include: { ...listInclude, documents: { select: { id: true, type: true, fileName: true, size: true, status: true } }, events: { orderBy: { createdAt: "desc" }, select: { title: true, note: true, tone: true, createdAt: true, byName: true } } },
    }),
    prisma.businessProfile.count({ where }),
    prisma.businessProfile.groupBy({ by: ["status"], _count: { _all: true } }),
  ]);
  const items = rows.map((b) => {
    const submitted = b.events.filter((e) => e.title === SUBMITTED_EVENT);
    const decision = b.events.find((e) => e.title !== SUBMITTED_EVENT);
    return {
      ...toListDto(b), documents: b.documents,
      submittedAt: submitted[0]?.createdAt ?? b.createAt, attempt: Math.max(1, submitted.length),
      lastDecision: decision ? { title: decision.title, note: decision.note, tone: decision.tone, at: decision.createdAt, by: decision.byName } : null,
    };
  });
  return { items, meta: { ...paginationMeta(pagination, total), counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])) } };
};

/* ------------------------------ decisions (state machine) ------------------------------ */
export type Decision = "verify" | "reject" | "suspend" | "reactivate";
const RULES: Record<Decision, { from: Status[]; title: string; tone: "SUCCESS" | "DANGER" | "WARNING" | "INFO" }> = {
  verify: { from: ["PENDING"], title: "Verified", tone: "SUCCESS" },
  reject: { from: ["PENDING"], title: "Rejected", tone: "DANGER" },
  suspend: { from: ["VERIFIED", "PENDING"], title: "Suspended", tone: "WARNING" },
  reactivate: { from: ["SUSPENDED"], title: "Reactivated", tone: "INFO" },
};

const decide = async (id: string, decision: Decision, actor: { id: string; name: string }, note = "") => {
  const rule = RULES[decision];
  const result = await prisma.$transaction(async (tx) => {
    const b = await tx.businessProfile.findUnique({ where: { id }, include: { _count: { select: { documents: true } } } });
    if (!b) throw new AppError("Business not found", 404);
    if (!rule.from.includes(b.status)) throw new AppError(`You cannot ${decision} a business that is ${b.status.toLowerCase()}.`, 409);
    if (decision === "verify" && b._count.documents === 0) throw new AppError("This business has not uploaded any documents yet, so it cannot be verified.", 400);

    // reactivating a business that was never verified sends it back to the queue instead of skipping review
    const next: Status = decision === "verify" ? "VERIFIED" : decision === "reject" ? "REJECTED" : decision === "suspend" ? "SUSPENDED" : b.verifiedAt ? "VERIFIED" : "PENDING";
    await tx.businessProfile.update({ where: { id }, data: { status: next, ...(decision === "verify" ? { verifiedAt: new Date() } : {}) } });
    if (decision === "verify") await tx.businessDocument.updateMany({ where: { businessId: id }, data: { status: "APPROVED" } });
    if (decision === "reject") await tx.businessDocument.updateMany({ where: { businessId: id }, data: { status: "REJECTED" } });
    await addEvent(tx, id, { title: rule.title, byId: actor.id, byName: actor.name, note, tone: rule.tone });
    return { id, name: b.businessName, ownerId: b.accountId, before: b.status, after: next };
  });
  await notifyBusinessDecision(decision, result.ownerId, result.name, note);
  return result;
};

/* ----------------------------------- notes ----------------------------------- */
const getNote = async (id: string) => {
  const b = await prisma.businessProfile.findUnique({ where: { id }, select: { adminNote: true, adminNoteUpdatedAt: true } });
  if (!b) throw new AppError("Business not found", 404);
  return { note: b.adminNote, updatedAt: b.adminNoteUpdatedAt };
};
const saveNote = async (id: string, note: string) => {
  const b = await prisma.businessProfile.findUnique({ where: { id }, select: { businessName: true } });
  if (!b) throw new AppError("Business not found", 404);
  await prisma.businessProfile.update({ where: { id }, data: { adminNote: note, adminNoteUpdatedAt: new Date() } });
  return { name: b.businessName, note };
};

export const adminBusinessesService = { list, getById, verifications, decide, getNote, saveNote };
