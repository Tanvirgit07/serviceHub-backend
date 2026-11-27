import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { getSetting } from "../platform/platform.service.js";
import { notifyReview } from "./review.notify.js";
import { editDeadline, findFlaggedKeyword, lockRatingTargets, recalcRatings, replyDto } from "./review.shared.js";

const ownInclude = {
  service: { select: { id: true, title: true, images: { orderBy: { sortOrder: "asc" as const }, take: 1, select: { url: true } } } },
  order: { select: { id: true, number: true, completedAt: true } },
  provider: { select: { id: true, name: true, businessProfile: { select: { id: true, businessName: true } } } },
  reply: true,
} satisfies Prisma.ReviewInclude;
type OwnRow = Prisma.ReviewGetPayload<{ include: typeof ownInclude }>;

/** The author's own view: includes the moderation status (never the moderator's reasons) and how long editing is still possible. */
const toOwnDto = (r: OwnRow, windowDays: number) => {
  const editableUntil = editDeadline(r.createdAt, windowDays);
  return {
    id: r.id, rating: r.rating, text: r.text, status: r.status, createdAt: r.createdAt, editedAt: r.editedAt,
    canEdit: r.deletedAt === null && Date.now() < editableUntil.getTime(), editableUntil,
    order: r.order,
    service: { id: r.service.id, title: r.service.title, image: r.service.images[0]?.url ?? null },
    provider: { id: r.provider.id, businessId: r.provider.businessProfile?.id ?? null, name: r.provider.businessProfile?.businessName ?? r.provider.name },
    reply: replyDto(r.reply),
  };
};

const isUniqueViolation = (e: unknown) => (e as { code?: string }).code === "P2002";
const businessIdOf = async (providerId: string) => (await prisma.businessProfile.findUnique({ where: { accountId: providerId }, select: { id: true } }))?.id ?? null;
const getOwn = async (customerId: string, id: string) => {
  const [row, { editWindowDays }] = await Promise.all([prisma.review.findFirst({ where: { id, customerId, deletedAt: null }, include: ownInclude }), getSetting("reviews")]);
  if (!row) throw new AppError("Review not found", 404);
  return toOwnDto(row, editWindowDays);
};

const assertEditable = (createdAt: Date, windowDays: number) => {
  if (Date.now() >= editDeadline(createdAt, windowDays).getTime()) {
    throw new AppError(`Reviews can only be changed within ${windowDays} day${windowDays === 1 ? "" : "s"} of posting — that time has passed`, 403);
  }
};

/** POST /orders/:id/review */
const create = async (customerId: string, orderId: string, input: { rating: number; text: string }) => {
  // 404 for somebody else's order: never reveal that it exists
  const order = await prisma.order.findFirst({ where: { id: orderId, customerId }, select: { id: true, status: true, serviceId: true, providerId: true, review: { select: { id: true } } } });
  if (!order) throw new AppError("Order not found", 404);
  if (order.status !== "COMPLETED") throw new AppError("You can review an order once the service has been completed", 409);
  if (order.review) throw new AppError("You have already reviewed this order", 409);

  const businessId = await businessIdOf(order.providerId);
  const keyword = input.text ? await findFlaggedKeyword(input.text) : null;

  let review;
  try {
    review = await prisma.$transaction(async (tx) => {
      await lockRatingTargets(tx, order.serviceId, businessId); // serialise with every other writer of these two aggregates
      const created = await tx.review.create({
        data: {
          orderId: order.id, customerId, serviceId: order.serviceId, providerId: order.providerId, businessId, rating: input.rating, text: input.text,
          status: keyword ? "FLAGGED" : "VISIBLE", flaggedReason: keyword ? `Contains a flagged keyword: "${keyword}"` : null,
        },
      });
      await recalcRatings(tx, order.serviceId, businessId); // same transaction: the review and the two averages commit together
      return created;
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError("You have already reviewed this order", 409); // two requests raced; the unique orderId decided
    throw e;
  }
  await notifyReview("review.created", review);
  return getOwn(customerId, review.id);
};

/** PATCH /reviews/:id — rating and/or text, only inside the edit window. A keyword hit puts a visible review back in the moderation queue. */
const update = async (customerId: string, id: string, input: { rating?: number; text?: string }) => {
  const pre = await prisma.review.findFirst({ where: { id, customerId, deletedAt: null }, select: { serviceId: true, businessId: true } });
  if (!pre) throw new AppError("Review not found", 404);
  const { editWindowDays } = await getSetting("reviews");
  const keyword = input.text ? await findFlaggedKeyword(input.text) : null;

  await prisma.$transaction(async (tx) => {
    await lockRatingTargets(tx, pre.serviceId, pre.businessId);
    const current = await tx.review.findFirst({ where: { id, customerId, deletedAt: null } }); // re-read under the lock: an admin may have moderated it meanwhile
    if (!current) throw new AppError("Review not found", 404);
    assertEditable(current.createdAt, editWindowDays);
    const flag = keyword && current.status === "VISIBLE";
    await tx.review.update({
      where: { id },
      data: {
        rating: input.rating, text: input.text, editedAt: new Date(),
        ...(flag ? { status: "FLAGGED", flaggedReason: `Contains a flagged keyword: "${keyword}"` } : {}),
      },
    });
    await recalcRatings(tx, pre.serviceId, pre.businessId);
  });
  return getOwn(customerId, id);
};

/** DELETE /reviews/:id — soft delete (the order stays reviewed: one review per order, ever). */
const remove = async (customerId: string, id: string) => {
  const pre = await prisma.review.findFirst({ where: { id, customerId, deletedAt: null }, select: { serviceId: true, businessId: true } });
  if (!pre) throw new AppError("Review not found", 404);
  const { editWindowDays } = await getSetting("reviews");

  await prisma.$transaction(async (tx) => {
    await lockRatingTargets(tx, pre.serviceId, pre.businessId);
    const current = await tx.review.findFirst({ where: { id, customerId, deletedAt: null }, select: { createdAt: true } });
    if (!current) throw new AppError("Review not found", 404);
    assertEditable(current.createdAt, editWindowDays);
    await tx.review.update({ where: { id }, data: { deletedAt: new Date() } });
    await recalcRatings(tx, pre.serviceId, pre.businessId);
  });
};

/** GET /me/reviews */
const listMine = async (customerId: string, q: { page?: string; limit?: string }) => {
  const pagination = getPagination(q);
  const where: Prisma.ReviewWhereInput = { customerId, deletedAt: null };
  const [rows, total, { editWindowDays }] = await Promise.all([
    prisma.review.findMany({ where, include: ownInclude, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.review.count({ where }),
    getSetting("reviews"),
  ]);
  return { items: rows.map((r) => toOwnDto(r, editWindowDays)), meta: { ...paginationMeta(pagination, total), editWindowDays } };
};

/** GET /me/reviews/pending — completed orders that have no review yet (a deleted review still counts as reviewed). */
const listPending = async (customerId: string, q: { page?: string; limit?: string }) => {
  const pagination = getPagination(q);
  const where: Prisma.OrderWhereInput = { customerId, status: "COMPLETED", review: { is: null } };
  const [rows, total] = await Promise.all([
    prisma.order.findMany({
      where, orderBy: [{ completedAt: { sort: "desc", nulls: "last" } }, { id: "asc" }], skip: pagination.skip, take: pagination.take,
      select: {
        id: true, number: true, completedAt: true,
        service: { select: { id: true, title: true, images: { orderBy: { sortOrder: "asc" }, take: 1, select: { url: true } } } },
        provider: { select: { id: true, name: true, businessProfile: { select: { id: true, businessName: true } } } },
      },
    }),
    prisma.order.count({ where }),
  ]);
  const items = rows.map((o) => ({
    orderId: o.id, number: o.number, completedAt: o.completedAt,
    service: { id: o.service.id, title: o.service.title, image: o.service.images[0]?.url ?? null },
    provider: { id: o.provider.id, businessId: o.provider.businessProfile?.id ?? null, name: o.provider.businessProfile?.businessName ?? o.provider.name },
  }));
  return { items, meta: paginationMeta(pagination, total) };
};

export const reviewCustomerService = { create, update, remove, listMine, listPending };
