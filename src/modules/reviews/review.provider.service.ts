import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { notifyReview } from "./review.notify.js";
import { replyDto, summarize } from "./review.shared.js";
import type { ProviderReviewQuery } from "./reviews.validation.js";

const include = (providerId: string) => ({
  customer: { select: { name: true, avatarUrl: true } },
  service: { select: { id: true, title: true } },
  order: { select: { id: true, number: true } },
  reply: true,
  reports: { where: { reporterId: providerId }, orderBy: { createdAt: "desc" as const }, take: 1, select: { id: true, status: true, reason: true, createdAt: true } },
}) satisfies Prisma.ReviewInclude;
type Row = Prisma.ReviewGetPayload<{ include: ReturnType<typeof include> }>;

/** The provider knows the customer from the order, so the full name is fine here (still no e-mail / phone). */
const toDto = (r: Row) => ({
  id: r.id, rating: r.rating, text: r.text, status: r.status, createdAt: r.createdAt, editedAt: r.editedAt,
  customer: { name: r.customer.name, avatarUrl: r.customer.avatarUrl },
  service: r.service, order: r.order,
  reply: replyDto(r.reply),
  report: r.reports[0] ?? null,
});

/** Providers see VISIBLE and HIDDEN reviews of their own services (HIDDEN = the outcome of a report). FLAGGED ones are still undecided and stay private. */
const ownWhere = (providerId: string): Prisma.ReviewWhereInput => ({ providerId, deletedAt: null, status: { in: ["VISIBLE", "HIDDEN"] } });

const list = async (providerId: string, q: ProviderReviewQuery) => {
  const pagination = getPagination(q);
  const base = ownWhere(providerId);
  const filters: Prisma.ReviewWhereInput[] = [base];
  if (q.status) filters.push({ status: q.status });
  if (q.rating) filters.push({ rating: q.rating });
  if (q.serviceId) filters.push({ serviceId: q.serviceId });
  if (q.replied !== undefined) filters.push({ reply: q.replied ? { isNot: null } : { is: null } });
  if (q.search) {
    const c = { contains: q.search, mode: "insensitive" as const };
    filters.push({ OR: [{ text: c }, { customer: { name: c } }, { service: { title: c } }, { order: { number: c } }] });
  }
  const where: Prisma.ReviewWhereInput = { AND: filters };
  const visible: Prisma.ReviewWhereInput = { providerId, deletedAt: null, status: "VISIBLE" };

  const [rows, total, summary, hidden, replied, openReports] = await Promise.all([
    prisma.review.findMany({ where, include: include(providerId), orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.review.count({ where }),
    summarize(visible),
    prisma.review.count({ where: { ...base, status: "HIDDEN" } }),
    prisma.review.count({ where: { ...visible, reply: { isNot: null } } }),
    prisma.reviewReport.count({ where: { reporterId: providerId, status: "OPEN" } }),
  ]);
  const positive = await prisma.review.count({ where: { ...visible, rating: { gte: 4 } } });
  const counts = { visible: summary.ratingCount, hidden, replied, unreplied: summary.ratingCount - replied, openReports };
  const percent = (n: number) => (summary.ratingCount ? Math.round((n / summary.ratingCount) * 100) : 0);
  return { items: rows.map(toDto), meta: { ...paginationMeta(pagination, total), summary: { ...summary, responseRate: percent(replied), positivePercent: percent(positive) }, counts } };
};

/** 404 when the review is not on one of the caller's own services (or is deleted) — the same answer as for a review that does not exist. */
const ownVisible = async (providerId: string, id: string) => {
  const review = await prisma.review.findFirst({ where: { id, providerId, deletedAt: null }, select: { id: true, status: true } });
  if (!review) throw new AppError("Review not found", 404);
  if (review.status !== "VISIBLE") throw new AppError("This review is not public, so it cannot be replied to or reported", 409);
  return review;
};

const load = async (providerId: string, id: string) => toDto((await prisma.review.findFirstOrThrow({ where: { id, providerId }, include: include(providerId) })));

/** POST /reviews/:id/reply — creates the reply or replaces the existing one (one reply per review). */
const saveReply = async (providerId: string, id: string, text: string) => {
  await ownVisible(providerId, id);
  const existing = await prisma.reviewReply.findUnique({ where: { reviewId: id }, select: { id: true } });
  await prisma.reviewReply.upsert({ where: { reviewId: id }, create: { reviewId: id, authorId: providerId, text }, update: { text, authorId: providerId } });
  if (!existing) await notifyReview("review.replied", await prisma.review.findUniqueOrThrow({ where: { id } }));
  return load(providerId, id);
};

/** DELETE /reviews/:id/reply */
const removeReply = async (providerId: string, id: string) => {
  if (!(await prisma.review.findFirst({ where: { id, providerId, deletedAt: null }, select: { id: true } }))) throw new AppError("Review not found", 404);
  const { count } = await prisma.reviewReply.deleteMany({ where: { reviewId: id } });
  if (count === 0) throw new AppError("There is no reply to remove", 404);
};

/** POST /reviews/:id/report — one OPEN report per review per provider. Nothing changes publicly; an admin decides. */
const report = async (providerId: string, id: string, reason: string) => {
  await ownVisible(providerId, id);
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Review" WHERE id = ${id} FOR UPDATE`; // two parallel reports of the same review take turns
    if (await tx.reviewReport.findFirst({ where: { reviewId: id, reporterId: providerId, status: "OPEN" }, select: { id: true } })) {
      throw new AppError("You have already reported this review — it is waiting for a decision", 409);
    }
    await tx.reviewReport.create({ data: { reviewId: id, reporterId: providerId, reporterRole: "PROVIDER", reason } });
    await tx.review.update({ where: { id }, data: { reportedReason: reason } });
  });
  await notifyReview("review.reported", await prisma.review.findUniqueOrThrow({ where: { id } }));
  return load(providerId, id);
};

export const reviewProviderService = { list, saveReply, removeReply, report };
