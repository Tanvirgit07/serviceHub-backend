import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";
import { getSetting } from "../platform/platform.service.js";

export const RATINGS = [1, 2, 3, 4, 5] as const;
const DAY_MS = 86_400_000;

/* --------------------------------------------- text & names --------------------------------------------- */
/** Plain text only: tags are stripped, and any `<` / `>` that is left over (e.g. from decoded entities) is dropped. */
export const toPlainText = (v: string) => stripHtml(v).replace(/[<>]/g, "").trim();

/** What the public sees of a reviewer: first name + initial of the last name ("Anika R."). Never an e-mail. */
export const maskName = (name: string) => {
  const clean = name.includes("@") ? "" : name.trim().replace(/\s+/g, " ");
  if (!clean) return "ServiceHub customer";
  const parts = clean.split(" ");
  const last = parts.length > 1 ? parts[parts.length - 1]! : "";
  return last ? `${parts[0]} ${last.charAt(0).toUpperCase()}.` : parts[0]!;
};

/** The first configured keyword the text contains (case-insensitive), or null. */
export const findFlaggedKeyword = async (text: string): Promise<string | null> => {
  const { autoFlag, flaggedKeywords } = await getSetting("reviews");
  if (!autoFlag) return null;
  const lower = text.toLowerCase();
  return flaggedKeywords.find((k) => lower.includes(k)) ?? null;
};

export const editDeadline = (createdAt: Date, windowDays: number) => new Date(createdAt.getTime() + windowDays * DAY_MS);

/* ------------------------------------------ rating aggregates ------------------------------------------ */
/**
 * Serialises every writer that touches the same service / business ratings for the rest of the transaction
 * (row locks are released on commit). Without it two parallel reviews could each compute an aggregate that misses
 * the other one. Always service first, business second, so two transactions can never deadlock.
 */
export const lockRatingTargets = async (tx: Prisma.TransactionClient, serviceId: string, businessId: string | null) => {
  await tx.$queryRaw`SELECT id FROM "Service" WHERE id = ${serviceId} FOR UPDATE`;
  if (businessId) await tx.$queryRaw`SELECT id FROM "BusinessProfile" WHERE id = ${businessId} FOR UPDATE`;
};

/**
 * Recomputes `ratingAvg` / `ratingCount` of the service AND the business from the review rows (a single aggregate each,
 * no incremental math, so it can never drift). Only VISIBLE, non-deleted reviews count. Call it INSIDE the same transaction
 * as the review write, after `lockRatingTargets`.
 */
export const recalcRatings = async (tx: Prisma.TransactionClient, serviceId: string, businessId: string | null) => {
  const counted = { status: "VISIBLE", deletedAt: null } as const;
  const stats = async (where: Prisma.ReviewWhereInput) => {
    const a = await tx.review.aggregate({ where: { ...where, ...counted }, _avg: { rating: true }, _count: { _all: true } });
    return { ratingAvg: Math.round((a._avg.rating ?? 0) * 100) / 100, ratingCount: a._count._all };
  };
  await tx.service.update({ where: { id: serviceId }, data: await stats({ serviceId }) });
  if (businessId) await tx.businessProfile.update({ where: { id: businessId }, data: await stats({ businessId }) });
};

/* ------------------------------------------------ summary ------------------------------------------------ */
export interface RatingSummary { ratingAvg: number; ratingCount: number; distribution: Record<"1" | "2" | "3" | "4" | "5", number> }

/** Average, count and 1–5 distribution of whatever `where` selects (the caller decides which reviews count). */
export const summarize = async (where: Prisma.ReviewWhereInput): Promise<RatingSummary> => {
  const rows = await prisma.review.groupBy({ by: ["rating"], where, _count: { _all: true } });
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } as Record<number, number>;
  for (const r of rows) distribution[r.rating] = r._count._all;
  const ratingCount = RATINGS.reduce((t, n) => t + distribution[n]!, 0);
  const sum = RATINGS.reduce((t, n) => t + n * distribution[n]!, 0);
  return { ratingAvg: ratingCount ? Math.round((sum / ratingCount) * 100) / 100 : 0, ratingCount, distribution: distribution as RatingSummary["distribution"] };
};

/* -------------------------------------------------- DTOs -------------------------------------------------- */
export const replyDto = (r: { text: string; createdAt: Date; updatedAt: Date } | null) => (r ? { text: r.text, createdAt: r.createdAt, updatedAt: r.updatedAt } : null);

export const publicInclude = {
  customer: { select: { name: true, avatarUrl: true } },
  service: { select: { id: true, title: true } },
  reply: true,
} satisfies Prisma.ReviewInclude;
export type PublicRow = Prisma.ReviewGetPayload<{ include: typeof publicInclude }>;

/** Public card: masked reviewer name, no ids of people, no status. */
export const toPublicDto = (r: PublicRow) => ({
  id: r.id, rating: r.rating, text: r.text, createdAt: r.createdAt, editedAt: r.editedAt,
  customer: { name: maskName(r.customer.name), avatarUrl: r.customer.avatarUrl },
  service: r.service,
  reply: replyDto(r.reply),
});
