import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import type { AuditListQuery } from "./admin_audit.validation.js";

const whereFor = (q: Partial<AuditListQuery>): Prisma.AuditLogWhereInput => ({
  ...(q.actorId ? { actorId: q.actorId } : {}),
  ...(q.action ? { action: q.action } : {}),
  ...(q.category ? { category: q.category } : {}),
  ...(q.entityType ? { entityType: q.entityType } : {}),
  ...(q.entityId ? { entityId: q.entityId } : {}),
  ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lte: new Date(q.to) } : {}) } } : {}),
  ...(q.search
    ? { OR: [
        { summary: { contains: q.search, mode: "insensitive" as const } },
        { actorName: { contains: q.search, mode: "insensitive" as const } },
        { entityLabel: { contains: q.search, mode: "insensitive" as const } },
        { action: { contains: q.search, mode: "insensitive" as const } },
      ] }
    : {}),
});

/** List rows omit before/after (can be large); the detail endpoint returns them. */
const listSelect = {
  id: true, actorId: true, actorName: true, actorRole: true, action: true, summary: true, category: true,
  entityType: true, entityId: true, entityLabel: true, ip: true, userAgent: true, createdAt: true,
} satisfies Prisma.AuditLogSelect;

const list = async (q: AuditListQuery) => {
  const pagination = getPagination(q);
  const where = whereFor(q);
  const [items, total] = await Promise.all([
    prisma.auditLog.findMany({ where, select: listSelect, orderBy: [{ [q.sortBy]: q.sortOrder }, { id: "desc" }], skip: pagination.skip, take: pagination.take }),
    prisma.auditLog.count({ where }),
  ]);
  return { items, meta: paginationMeta(pagination, total) };
};

const getById = async (id: string) => {
  const log = await prisma.auditLog.findUnique({ where: { id } });
  if (!log) throw new AppError("Audit log not found", 404);
  return log;
};

/** Neutralises spreadsheet formula injection (=, +, -, @) on top of normal CSV quoting. */
const csvCell = (v: unknown) => {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const exportCsv = async (q: Partial<AuditListQuery>) => {
  const rows = await prisma.auditLog.findMany({ where: whereFor(q), orderBy: { createdAt: "desc" }, take: 5000 });
  const header = ["id", "time", "actor", "role", "category", "action", "summary", "entityType", "entityId", "entityLabel", "ip"];
  const lines = rows.map((r) =>
    [r.id, r.createdAt.toISOString(), r.actorName, r.actorRole, r.category, r.action, r.summary, r.entityType, r.entityId, r.entityLabel, r.ip].map(csvCell).join(","));
  return [header.join(","), ...lines].join("\n");
};

export const adminAuditService = { list, getById, exportCsv };
