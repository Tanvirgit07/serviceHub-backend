import type { Prisma, Review } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { getSetting } from "../platform/platform.service.js";
import { notifyReview } from "./review.notify.js";
import { lockRatingTargets, recalcRatings, replyDto, summarize } from "./review.shared.js";
import type { AdminReviewQuery } from "./reviews.validation.js";

const include = {
  customer: { select: { id: true, name: true, email: true, avatarUrl: true } },
  service: { select: { id: true, title: true } },
  provider: { select: { id: true, name: true, businessProfile: { select: { id: true, businessName: true } } } },
  order: { select: { id: true, number: true, status: true, completedAt: true } },
  reply: true,
  reports: { orderBy: { createdAt: "desc" as const } },
} satisfies Prisma.ReviewInclude;
type Row = Prisma.ReviewGetPayload<{ include: typeof include }>;

const toItemDto = (r: Row) => ({
  id: r.id, rating: r.rating, text: r.text, status: r.status,
  flaggedReason: r.flaggedReason, hiddenReason: r.hiddenReason, reportedReason: r.reportedReason,
  openReports: r.reports.filter((x) => x.status === "OPEN").length, reportCount: r.reports.length,
  createdAt: r.createdAt, editedAt: r.editedAt, deletedAt: r.deletedAt, moderatedAt: r.moderatedAt,
  customer: r.customer, service: r.service,
  provider: { id: r.provider.id, businessId: r.provider.businessProfile?.id ?? null, name: r.provider.businessProfile?.businessName ?? r.provider.name },
  order: { id: r.order.id, number: r.order.number },
  reply: replyDto(r.reply),
});

const ORDER: Record<AdminReviewQuery["sort"], Prisma.ReviewOrderByWithRelationInput[]> = {
  newest: [{ createdAt: "desc" }, { id: "asc" }],
  oldest: [{ createdAt: "asc" }, { id: "asc" }],
  highest: [{ rating: "desc" }, { createdAt: "desc" }, { id: "asc" }],
  lowest: [{ rating: "asc" }, { createdAt: "desc" }, { id: "asc" }],
};

const OPEN_REPORT: Prisma.ReviewReportWhereInput = { status: "OPEN" };

const list = async (q: AdminReviewQuery) => {
  const pagination = getPagination(q);
  const filters: Prisma.ReviewWhereInput[] = [{ deletedAt: null }];
  if (q.status) filters.push({ status: q.status });
  if (q.flagged !== undefined) filters.push({ status: q.flagged ? "FLAGGED" : { not: "FLAGGED" } });
  if (q.reported !== undefined) filters.push(q.reported ? { reports: { some: OPEN_REPORT } } : { reports: { none: OPEN_REPORT } });
  if (q.rating) filters.push({ rating: q.rating });
  if (q.serviceId) filters.push({ serviceId: q.serviceId });
  if (q.providerId) filters.push({ OR: [{ providerId: q.providerId }, { businessId: q.providerId }] });
  if (q.search) {
    const c = { contains: q.search, mode: "insensitive" as const };
    filters.push({ OR: [{ text: c }, { customer: { OR: [{ name: c }, { email: c }] } }, { service: { title: c } }, { order: { number: c } }, { provider: { OR: [{ name: c }, { businessProfile: { is: { businessName: c } } }] } }] });
  }
  const where: Prisma.ReviewWhereInput = { AND: filters };
  const alive: Prisma.ReviewWhereInput = { deletedAt: null };

  const [rows, total, byStatus, openReports, summary, settings] = await Promise.all([
    prisma.review.findMany({ where, include, orderBy: ORDER[q.sort], skip: pagination.skip, take: pagination.take }),
    prisma.review.count({ where }),
    prisma.review.groupBy({ by: ["status"], where: alive, _count: { _all: true } }),
    prisma.reviewReport.count({ where: { ...OPEN_REPORT, review: alive } }),
    summarize({ ...alive, status: "VISIBLE" }),
    getSetting("reviews"),
  ]);
  const n = (s: string) => byStatus.find((g) => g.status === s)?._count._all ?? 0;
  // counts ignore the filters on purpose (they feed the tabs); the keyword settings are included so a moderator without the Settings permission can still show them
  const counts = { all: n("VISIBLE") + n("HIDDEN") + n("FLAGGED"), VISIBLE: n("VISIBLE"), HIDDEN: n("HIDDEN"), FLAGGED: n("FLAGGED"), openReports };
  return { items: rows.map(toItemDto), meta: { ...paginationMeta(pagination, total), counts, summary, settings } };
};

const getRow = async (id: string) => {
  const row = await prisma.review.findUnique({ where: { id }, include });
  if (!row) throw new AppError("Review not found", 404);
  return row;
};

/** Detail = list item + every report (with reporter / decider names) + the order link. */
const get = async (id: string) => {
  const row = await getRow(id);
  const ids = [...new Set(row.reports.flatMap((r) => [r.reporterId, r.decidedBy].filter((x): x is string => !!x)))];
  const names = new Map((await prisma.account.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((a) => [a.id, a.name]));
  return {
    ...toItemDto(row),
    order: { id: row.order.id, number: row.order.number, status: row.order.status, completedAt: row.order.completedAt },
    reports: row.reports.map((r) => ({
      id: r.id, reporterId: r.reporterId, reporterName: names.get(r.reporterId) ?? "Unknown", reporterRole: r.reporterRole, reason: r.reason, status: r.status,
      decidedBy: r.decidedBy, decidedByName: r.decidedBy ? names.get(r.decidedBy) ?? null : null, decidedAt: r.decidedAt, decisionNote: r.decisionNote, createdAt: r.createdAt,
    })),
  };
};

const snapshot = (r: { status: string; flaggedReason: string | null; hiddenReason: string | null }) => ({ status: r.status, flaggedReason: r.flaggedReason, hiddenReason: r.hiddenReason });

/**
 * Runs one moderation change: the review row, the report rows AND both rating aggregates move together in ONE transaction.
 * Returns the before/after snapshots for the audit log.
 */
const moderate = async (id: string, apply: (tx: Prisma.TransactionClient, current: Review) => Promise<void>) => {
  const pre = await prisma.review.findUnique({ where: { id }, select: { serviceId: true, businessId: true } });
  if (!pre) throw new AppError("Review not found", 404);
  const before = await prisma.$transaction(async (tx) => {
    await lockRatingTargets(tx, pre.serviceId, pre.businessId);
    const current = await tx.review.findUnique({ where: { id } }); // re-read under the lock so two admins cannot both "hide" the same review
    if (!current) throw new AppError("Review not found", 404);
    if (current.deletedAt) throw new AppError("The customer has deleted this review", 409);
    await apply(tx, current);
    await recalcRatings(tx, pre.serviceId, pre.businessId);
    return current;
  });
  const after = await prisma.review.findUniqueOrThrow({ where: { id } });
  return { before, after };
};

const hide = async (id: string, adminId: string, reason: string) => {
  const { before, after } = await moderate(id, async (tx, current) => {
    if (current.status === "HIDDEN") throw new AppError("This review is already hidden", 409);
    const now = new Date();
    await tx.review.update({ where: { id }, data: { status: "HIDDEN", hiddenReason: reason, moderatedBy: adminId, moderatedAt: now } });
    // hiding is the action every open report asked for
    await tx.reviewReport.updateMany({ where: { reviewId: id, status: "OPEN" }, data: { status: "ACTIONED", decidedBy: adminId, decidedAt: now } });
  });
  await notifyReview("review.hidden", after);
  return { review: await get(id), before: snapshot(before), after: snapshot(after) };
};

/** Publishes a FLAGGED review (approve) or brings a HIDDEN one back. Open reports are left for `dismissReports`. */
const show = async (id: string, adminId: string) => {
  const { before, after } = await moderate(id, async (tx, current) => {
    if (current.status === "VISIBLE") throw new AppError("This review is already visible", 409);
    await tx.review.update({ where: { id }, data: { status: "VISIBLE", hiddenReason: null, flaggedReason: null, moderatedBy: adminId, moderatedAt: new Date() } });
  });
  return { review: await get(id), before: snapshot(before), after: snapshot(after) };
};

/** Closes every OPEN report of the review as DISMISSED. The review itself is untouched. */
const dismissReports = async (id: string, adminId: string, note: string) => {
  const open = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Review" WHERE id = ${id} FOR UPDATE`;
    if (!(await tx.review.findUnique({ where: { id }, select: { id: true } }))) throw new AppError("Review not found", 404);
    const { count } = await tx.reviewReport.updateMany({ where: { reviewId: id, status: "OPEN" }, data: { status: "DISMISSED", decidedBy: adminId, decidedAt: new Date(), decisionNote: note } });
    if (count === 0) throw new AppError("This review has no open reports", 409);
    await tx.review.update({ where: { id }, data: { reportedReason: null } });
    return count;
  });
  return { review: await get(id), before: { openReports: open }, after: { openReports: 0 } };
};

export const reviewAdminService = { list, get, hide, show, dismissReports };
