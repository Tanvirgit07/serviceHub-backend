import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { detailInclude, itemInclude, publicWhere, toItemDto, toPublicDetailDto } from "./service.shared.js";
import type { PublicServiceQuery } from "./service.validation.js";

/** Same buckets as the website: quick < 1 h, standard 1–3 h, long 3 h+. */
const DURATION: Record<NonNullable<PublicServiceQuery["duration"]>, Prisma.IntNullableFilter> = {
  quick: { lt: 60 }, standard: { gte: 60, lt: 180 }, long: { gte: 180 },
};

const areaFilter = (area: string): Prisma.ServiceWhereInput => {
  const areas = area.split(",").map((a) => a.trim()).filter(Boolean).slice(0, 10);
  if (!areas.length) return {};
  // service areas are stored as typed by the provider, so try the usual spellings of each name
  const variants = [...new Set(areas.flatMap((a) => [a, a.toLowerCase(), a.charAt(0).toUpperCase() + a.slice(1).toLowerCase()]))];
  return { provider: { businessProfile: { is: { OR: [...areas.map((a) => ({ city: { equals: a, mode: "insensitive" as const } })), { serviceAreas: { hasSome: variants } }] } } } };
};

/** Website filters. `ignoreCategory` powers the per-category counts (they honour every OTHER filter). */
const filtersFor = (q: PublicServiceQuery, ignoreCategory = false): Prisma.ServiceWhereInput[] => {
  const out: Prisma.ServiceWhereInput[] = [publicWhere(q.verified)];
  if (q.search) {
    const contains = { contains: q.search, mode: "insensitive" as const };
    out.push({ OR: [{ title: contains }, { description: contains }, { category: { name: contains } }, { provider: { businessProfile: { is: { businessName: contains } } } }] });
  }
  if (!ignoreCategory) {
    if (q.categoryId) out.push({ categoryId: q.categoryId });
    if (q.category) out.push({ category: { slug: q.category } });
  }
  if (q.subCategoryId) out.push({ subCategoryId: q.subCategoryId });
  if (q.area) out.push(areaFilter(q.area));
  if (q.providerId) out.push({ provider: { OR: [{ id: q.providerId }, { businessProfile: { is: { id: q.providerId } } }] } });
  if (q.minPrice !== undefined || q.maxPrice !== undefined) out.push({ price: { gte: q.minPrice, lte: q.maxPrice } });
  if (q.rating) out.push({ ratingAvg: { gte: q.rating } });
  if (q.duration) out.push({ duration: DURATION[q.duration] });
  if (q.available) out.push({ availability: true });
  return out;
};

const ORDER: Record<PublicServiceQuery["sort"], Prisma.ServiceOrderByWithRelationInput[]> = {
  popular: [{ ratingCount: "desc" }, { orders: { _count: "desc" } }, { createAt: "desc" }],
  price_asc: [{ price: "asc" }, { createAt: "desc" }],
  price_desc: [{ price: "desc" }, { createAt: "desc" }],
  newest: [{ createAt: "desc" }],
  rating: [{ ratingAvg: "desc" }, { ratingCount: "desc" }, { createAt: "desc" }],
};

const list = async (q: PublicServiceQuery) => {
  const pagination = getPagination(q);
  const where: Prisma.ServiceWhereInput = { AND: filtersFor(q) };
  const [rows, total, perCategory] = await Promise.all([
    prisma.service.findMany({ where, include: itemInclude, orderBy: [...ORDER[q.sort], { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.service.count({ where }),
    prisma.service.groupBy({ by: ["categoryId"], where: { AND: filtersFor(q, true) }, _count: { _all: true } }),
  ]);
  const categoryCounts = Object.fromEntries(perCategory.filter((c) => c.categoryId).map((c) => [c.categoryId as string, c._count._all]));
  return { items: rows.map(toItemDto), meta: { ...paginationMeta(pagination, total), categoryCounts } };
};

const getPublic = async (id: string) => {
  const s = await prisma.service.findFirst({ where: { id, ...publicWhere(true) }, include: detailInclude });
  if (!s) throw new AppError("Service not found", 404);

  const biz = await prisma.businessProfile.findUnique({
    where: { accountId: s.providerId },
    select: { id: true, businessName: true, description: true, logoUrl: true, coverUrl: true, city: true, serviceAreas: true, experienceYears: true, employees: true, isAcceptingOrders: true, verifiedAt: true, ratingAvg: true, ratingCount: true, account: { select: { createdAt: true } } },
  });
  const [servicesCount, related] = await Promise.all([
    prisma.service.count({ where: { providerId: s.providerId, ...publicWhere(true) } }),
    prisma.service.findMany({
      where: { AND: [publicWhere(true), { id: { not: id } }, s.categoryId ? { categoryId: s.categoryId } : { providerId: s.providerId }] },
      include: itemInclude, orderBy: [{ ratingAvg: "desc" }, { ratingCount: "desc" }, { createAt: "desc" }], take: 6,
    }),
  ]);

  return {
    ...toPublicDetailDto(s),
    providerCard: biz && {
      id: s.providerId, businessId: biz.id, name: biz.businessName, description: biz.description ?? "", logoUrl: biz.logoUrl, coverUrl: biz.coverUrl,
      city: biz.city, serviceAreas: biz.serviceAreas, experienceYears: biz.experienceYears, employees: biz.employees, isAcceptingOrders: biz.isAcceptingOrders,
      verified: true, verifiedAt: biz.verifiedAt, memberSince: biz.account.createdAt, servicesCount, ratingAvg: Number(biz.ratingAvg), ratingCount: biz.ratingCount,
    },
    related: related.map(toItemDto),
  };
};

/* --------------------------------- favourites --------------------------------- */
/** Only services that are still public can be added; rows of services that later go private are kept but hidden. */
const addFavorite = async (customerId: string, serviceId: string) => {
  if (!(await prisma.service.findFirst({ where: { id: serviceId, ...publicWhere(true) }, select: { id: true } }))) throw new AppError("Service not found", 404);
  const existing = await prisma.favorite.findUnique({ where: { customerId_serviceId: { customerId, serviceId } }, select: { id: true } });
  if (existing) return { serviceId, favorited: true, created: false };
  try {
    await prisma.favorite.create({ data: { customerId, serviceId } });
  } catch (e) {
    if ((e as { code?: string }).code !== "P2002") throw e; // a parallel request created it first: still idempotent
    return { serviceId, favorited: true, created: false };
  }
  return { serviceId, favorited: true, created: true };
};

const removeFavorite = async (customerId: string, serviceId: string) => {
  await prisma.favorite.deleteMany({ where: { customerId, serviceId } });
  return { serviceId, favorited: false };
};

const listFavorites = async (customerId: string, query: { page?: string; limit?: string }) => {
  const pagination = getPagination(query);
  const where: Prisma.FavoriteWhereInput = { customerId, service: publicWhere(true) };
  const [rows, total] = await Promise.all([
    prisma.favorite.findMany({ where, include: { service: { include: itemInclude } }, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.favorite.count({ where }),
  ]);
  return { items: rows.map((f) => ({ ...toItemDto(f.service), favoritedAt: f.createdAt })), meta: paginationMeta(pagination, total) };
};

const favoriteIds = async (customerId: string) =>
  (await prisma.favorite.findMany({ where: { customerId, service: publicWhere(true) }, select: { serviceId: true }, orderBy: { createdAt: "desc" } })).map((f) => f.serviceId);

export const servicePublicService = { list, getPublic, addFavorite, removeFavorite, listFavorites, favoriteIds };
