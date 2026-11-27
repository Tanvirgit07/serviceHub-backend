import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { publicWhere } from "../service/service.shared.js";
import { publicInclude, summarize, toPublicDto } from "./review.shared.js";
import type { PublicReviewQuery } from "./reviews.validation.js";

const ORDER: Record<PublicReviewQuery["sort"], Prisma.ReviewOrderByWithRelationInput[]> = {
  newest: [{ createdAt: "desc" }, { id: "asc" }],
  highest: [{ rating: "desc" }, { createdAt: "desc" }, { id: "asc" }],
  lowest: [{ rating: "asc" }, { createdAt: "desc" }, { id: "asc" }],
};

/**
 * What the public may read: VISIBLE, not deleted, and only of services that are themselves public (published, verified
 * business, active owner) — so suspending a business hides its reviews instantly, just like its services.
 */
const publicReviews = (extra: Prisma.ReviewWhereInput): Prisma.ReviewWhereInput => ({ status: "VISIBLE", deletedAt: null, service: publicWhere(true), ...extra });

const page = async (where: Prisma.ReviewWhereInput, q: PublicReviewQuery) => {
  const pagination = getPagination(q);
  const filtered: Prisma.ReviewWhereInput = q.rating ? { ...where, rating: q.rating } : where;
  const [rows, total, summary] = await Promise.all([
    prisma.review.findMany({ where: filtered, include: publicInclude, orderBy: ORDER[q.sort], skip: pagination.skip, take: pagination.take }),
    prisma.review.count({ where: filtered }),
    summarize(where), // the summary always describes ALL public reviews, not just the filtered page
  ]);
  return { items: rows.map(toPublicDto), meta: { ...paginationMeta(pagination, total), summary } };
};

/** GET /services/:id/reviews */
const forService = async (serviceId: string, q: PublicReviewQuery) => {
  if (!(await prisma.service.findFirst({ where: { id: serviceId, ...publicWhere(true) }, select: { id: true } }))) throw new AppError("Service not found", 404);
  return page(publicReviews({ serviceId }), q);
};

/** GET /providers/:id/reviews — `id` is a business id or the owner account id (same resolution as the public profile). */
const forProvider = async (id: string, q: PublicReviewQuery) => {
  const business = await prisma.businessProfile.findFirst({ where: { status: "VERIFIED", OR: [{ id }, { accountId: id }] }, select: { accountId: true } });
  if (!business) throw new AppError("Provider not found", 404);
  return page(publicReviews({ providerId: business.accountId }), q);
};

export const reviewPublicService = { forService, forProvider };
