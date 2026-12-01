import type { Prisma } from "../../generated/prisma/client.js";
import type { ServiceStatus } from "../../generated/prisma/enums.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";

/**
 * What the public may see. Everything is decided in the query (never by mutating rows), so suspending a
 * business hides its services instantly and lifting the suspension brings them back.
 *   verifiedOnly = true  (default) → the business must be VERIFIED
 *   verifiedOnly = false           → any business that is not SUSPENDED
 */
export const publicWhere = (verifiedOnly = true): Prisma.ServiceWhereInput => ({
  status: "PUBLISHED",
  deletedAt: null,
  provider: {
    status: "ACTIVE",
    deletedAt: null,
    ...(verifiedOnly ? { businessProfile: { is: { status: "VERIFIED" } } } : { NOT: { businessProfile: { is: { status: "SUSPENDED" } } } }),
  },
});

/** An edit that changes what the customer is buying (title, text, price, category, images) needs a fresh review. */
export const statusAfterMaterialEdit = (current: ServiceStatus, businessVerified: boolean): ServiceStatus =>
  current === "PUBLISHED" ? (businessVerified ? "PENDING_APPROVAL" : "DRAFT") : current;

const categoryPick = { select: { id: true, name: true, slug: true } } as const;
const subCategoryPick = { select: { id: true, name: true } } as const;

/* ------------------------------ list card (public + admin) ------------------------------ */
export const itemInclude = {
  category: categoryPick,
  subCategory: subCategoryPick,
  images: { orderBy: { sortOrder: "asc" as const }, take: 1, select: { url: true } },
  provider: { select: { id: true, name: true, businessProfile: { select: { id: true, businessName: true, logoUrl: true, status: true, city: true, ratingAvg: true, ratingCount: true } } } },
  _count: { select: { orders: true } },
} satisfies Prisma.ServiceInclude;
export type ItemRow = Prisma.ServiceGetPayload<{ include: typeof itemInclude }>;

export const toProviderCard = (p: ItemRow["provider"]) => ({
  id: p.id,
  businessId: p.businessProfile?.id ?? null,
  name: p.businessProfile?.businessName ?? p.name,
  logoUrl: p.businessProfile?.logoUrl ?? null,
  city: p.businessProfile?.city ?? null,
  verified: p.businessProfile?.status === "VERIFIED",
  ratingAvg: Number(p.businessProfile?.ratingAvg ?? 0),
  ratingCount: p.businessProfile?.ratingCount ?? 0,
});

/** Card shown in search results, related services and favourites. `ordersCount` is derived from Order rows. */
export const toItemDto = (s: ItemRow) => ({
  id: s.id,
  title: s.title,
  excerpt: stripHtml(s.description).slice(0, 180),
  price: Number(s.price),
  staffCommissionPercent: Number(s.staffCommissionPercent),
  availability: s.availability,
  duration: s.duration,
  isFeatured: s.isFeatured,
  ratingAvg: Number(s.ratingAvg),
  ratingCount: s.ratingCount,
  ordersCount: s._count.orders,
  image: s.images[0]?.url ?? null,
  category: s.category,
  subCategory: s.subCategory,
  provider: toProviderCard(s.provider),
  createdAt: s.createAt,
});

/* ------------------------------------ full detail ------------------------------------ */
export const detailInclude = {
  ...itemInclude,
  images: { orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }] },
  highlights: { orderBy: { sortOrder: "asc" as const } },
} satisfies Prisma.ServiceInclude;
export type DetailRow = Prisma.ServiceGetPayload<{ include: typeof detailInclude }>;

const imagesOf = (s: DetailRow) => s.images.map((i) => ({ id: i.id, url: i.url, sortOrder: i.sortOrder }));
const highlightsOf = (s: DetailRow) => s.highlights.map((h) => ({ id: h.id, type: h.type, text: h.text }));

/** Public page: no status flags, no moderation data. */
export const toPublicDetailDto = (s: DetailRow) => ({
  ...toItemDto(s),
  description: s.description,
  images: imagesOf(s),
  highlights: highlightsOf(s),
});

/** The owner's own view (also keeps the legacy fields the first provider UI reads). */
export const toOwnerDto = (s: DetailRow) => ({
  id: s.id,
  title: s.title,
  description: s.description,
  price: Number(s.price),
  staffCommissionPercent: Number(s.staffCommissionPercent),
  availability: s.availability,
  duration: s.duration,
  providerId: s.providerId,
  categoryId: s.categoryId,
  subCategoryId: s.subCategoryId,
  category: s.category,
  subCategory: s.subCategory,
  status: s.status,
  flagReason: s.flagReason,
  flagType: s.flagType,
  isFeatured: s.isFeatured,
  ratingAvg: Number(s.ratingAvg),
  ratingCount: s.ratingCount,
  ordersCount: s._count.orders,
  images: imagesOf(s),
  highlights: highlightsOf(s),
  submittedAt: s.submittedAt,
  createAt: s.createAt,
  updatedAt: s.updatedAt,
});
