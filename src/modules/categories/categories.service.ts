import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import { assertUploadConfigured } from "../../utils/cloudinaryGuard.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { resolveCommission } from "../payments/commission.service.js";
import type { CategoryListQuery, RequestListQuery } from "./categories.validation.js";

const include = {
  subCategories: { orderBy: [{ sortOrder: "asc" as const }, { name: "asc" as const }] },
  _count: { select: { services: { where: { deletedAt: null } } } },
} satisfies Prisma.CategoryInclude;
const publicInclude = {
  subCategories: { orderBy: [{ sortOrder: "asc" as const }, { name: "asc" as const }] },
  _count: { select: { services: { where: { deletedAt: null, status: "PUBLISHED" } } } },
} satisfies Prisma.CategoryInclude;
type CategoryRow = Prisma.CategoryGetPayload<{ include: typeof include }>;

export const toCategoryDto = (c: CategoryRow) => ({
  id: c.id, name: c.name, slug: c.slug, description: c.description, image: c.image, status: c.status,
  commissionRate: c.commissionRate === null ? null : Number(c.commissionRate),
  sortOrder: c.sortOrder, servicesCount: c._count.services,
  subCategories: c.subCategories.map((s) => ({ id: s.id, name: s.name, description: s.description, icon: s.icon, image: s.image })),
  createdAt: c.createdAt, updatedAt: c.updatedAt,
});

/** What the audit log stores for a category (small + diff friendly). */
const snapshot = (c: CategoryRow) => ({
  name: c.name, slug: c.slug, status: c.status, image: c.image,
  commissionRate: c.commissionRate === null ? null : Number(c.commissionRate), description: c.description,
});
const changed = (before: Record<string, unknown>, after: Record<string, unknown>) => {
  const b: Record<string, unknown> = {}; const a: Record<string, unknown> = {};
  for (const k of Object.keys(after)) if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) { b[k] = before[k]; a[k] = after[k]; }
  return { before: b, after: a };
};

const slugify = (v: string) => v.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "category";
const uniqueSlug = async (base: string, excludeId?: string) => {
  let slug = base;
  for (let i = 2; await prisma.category.findFirst({ where: { slug, ...(excludeId ? { NOT: { id: excludeId } } : {}) }, select: { id: true } }); i++) slug = `${base}-${i}`;
  return slug;
};
const assertNameFree = async (name: string, excludeId?: string) => {
  const clash = await prisma.category.findFirst({ where: { name: { equals: name, mode: "insensitive" }, ...(excludeId ? { NOT: { id: excludeId } } : {}) }, select: { id: true } });
  if (clash) throw new AppError("A category with this name already exists", 409);
};
const nextSort = async () => ((await prisma.category.aggregate({ _max: { sortOrder: true } }))._max.sortOrder ?? -1) + 1;

/** Best-effort cleanup of an uploaded image we own (never blocks the request). */
const dropImage = async (url: string | null | undefined) => {
  const m = url?.match(/\/upload\/(?:v\d+\/)?(servicehub\/categories\/[^./]+)\./);
  if (!m?.[1]) return;
  try { const { deleteImage } = await import("../../utils/imageUpload.js"); await deleteImage(m[1]); } catch { /* orphan is harmless */ }
};

const getRow = async (id: string) => {
  const c = await prisma.category.findUnique({ where: { id }, include });
  if (!c) throw new AppError("Category not found", 404);
  return c;
};

/* --------------------------------- public --------------------------------- */
const listPublic = async () => {
  const [cats, ratings] = await Promise.all([
    prisma.category.findMany({ where: { status: "ACTIVE" }, include: publicInclude, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    prisma.service.groupBy({
      by: ["categoryId"],
      where: { deletedAt: null, status: "PUBLISHED", ratingCount: { gt: 0 }, categoryId: { not: null } },
      _avg: { ratingAvg: true },
    }),
  ]);
  const ratingMap = new Map<string, number>(
    ratings.map((r) => [r.categoryId as string, Number(Number(r._avg.ratingAvg ?? 0).toFixed(1))])
  );
  return cats.map((c) => ({ ...toCategoryDto(c), avgRating: ratingMap.get(c.id) ?? 0 }));
};

const getPublic = async (slug: string) => {
  const c = await prisma.category.findFirst({ where: { slug, status: "ACTIVE" }, include: publicInclude });
  if (!c) throw new AppError("Category not found", 404);
  return toCategoryDto(c);
};

/* ---------------------------------- admin --------------------------------- */
const list = async (q: CategoryListQuery) => {
  const pagination = getPagination(q);
  const where: Prisma.CategoryWhereInput = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.search ? { OR: [{ name: { contains: q.search, mode: "insensitive" } }, { slug: { contains: q.search, mode: "insensitive" } }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.category.findMany({ where, include, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.category.count({ where }),
  ]);
  return { items: rows.map(toCategoryDto), meta: paginationMeta(pagination, total) };
};

const get = async (id: string) => toCategoryDto(await getRow(id));

interface SubInput { name: string; description?: string; icon?: string | null; image?: string | null }
interface CreateInput { name: string; slug?: string; description: string; image?: string | null; status: "ACTIVE" | "INACTIVE"; commissionRate?: number | null; subCategories: (string | SubInput)[] }
const normalizeSubs = (items: (string | SubInput)[]): SubInput[] => {
  const seen = new Set<string>();
  const out: SubInput[] = [];
  for (const raw of items) {
    const item = typeof raw === "string"
      ? { name: raw, description: "", icon: null, image: null }
      : { name: raw.name, description: raw.description?.trim() ?? "", icon: raw.icon ?? null, image: raw.image ?? null };
    const k = item.name.trim().toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push({ name: item.name.trim(), description: item.description, icon: item.icon, image: item.image });
  }
  return out;
};
const create = async (d: CreateInput) => {
  await assertNameFree(d.name);
  const subs = normalizeSubs(d.subCategories);
  const slug = await uniqueSlug(d.slug ?? slugify(d.name));
  const row = await prisma.category.create({
    data: {
      name: d.name, slug, description: d.description, image: d.image ?? null, status: d.status, commissionRate: d.commissionRate ?? null, sortOrder: await nextSort(),
      subCategories: { create: subs.map((s, i) => ({ name: s.name, description: s.description ?? "", icon: s.icon ?? null, image: s.image ?? null, sortOrder: i })) },
    },
    include,
  });
  return { category: toCategoryDto(row), after: snapshot(row) };
};

const update = async (id: string, patch: { name?: string; slug?: string; description?: string; image?: string | null; commissionRate?: number | null }) => {
  const current = await getRow(id);
  if (patch.name) await assertNameFree(patch.name, id);
  const slug = patch.slug && patch.slug !== current.slug ? await uniqueSlug(patch.slug, id) : undefined;
  if (patch.slug && slug && slug !== patch.slug) throw new AppError("This slug is already used by another category", 409);
  const row = await prisma.category.update({
    where: { id }, include,
    data: { name: patch.name, slug, description: patch.description, image: patch.image, commissionRate: patch.commissionRate },
  });
  if (patch.image !== undefined && current.image && current.image !== row.image) void dropImage(current.image);
  return { category: toCategoryDto(row), ...changed(snapshot(current), snapshot(row)) };
};

/** Disabling a category that services still use needs an explicit `force` (roadmap rule). */
const setStatus = async (id: string, status: "ACTIVE" | "INACTIVE", force = false) => {
  const current = await getRow(id);
  if (status === "INACTIVE" && current._count.services > 0 && !force) {
    throw new AppError(`${current._count.services} service(s) use this category. Confirm to disable it anyway (existing services stay as they are).`, 409);
  }
  const row = await prisma.category.update({ where: { id }, data: { status }, include });
  return { category: toCategoryDto(row), before: { status: current.status }, after: { status }, affectedServices: current._count.services };
};

const remove = async (id: string) => {
  const current = await getRow(id);
  if (current._count.services > 0) throw new AppError(`${current._count.services} service(s) use this category. Disable it instead of deleting.`, 409);
  await prisma.category.delete({ where: { id } });
  void dropImage(current.image);
  return { id, name: current.name, before: snapshot(current) };
};

const reorder = async (ids: string[]) => {
  if (new Set(ids).size !== ids.length) throw new AppError("Duplicate ids in the order list", 400);
  const found = await prisma.category.count({ where: { id: { in: ids } } });
  if (found !== ids.length) throw new AppError("One or more categories do not exist", 404);
  await prisma.$transaction(ids.map((id, i) => prisma.category.update({ where: { id }, data: { sortOrder: i }, select: { id: true } })));
  return { count: ids.length };
};

const uploadImage = async (file: Express.Multer.File) => {
  assertUploadConfigured("Please paste an image link instead.");
  const { uploadImage: up } = await import("../../utils/imageUpload.js");
  return up(file, "servicehub/categories");
};

const addSub = async (categoryId: string, name: string) => {
  const cat = await getRow(categoryId);
  if (cat.subCategories.some((s) => s.name.toLowerCase() === name.toLowerCase())) throw new AppError("This sub-category already exists", 409);
  const sub = await prisma.subCategory.create({ data: { categoryId, name, sortOrder: cat.subCategories.length } });
  return { category: cat, sub };
};
const findSub = async (categoryId: string, subId: string) => {
  const sub = await prisma.subCategory.findFirst({ where: { id: subId, categoryId }, include: { category: { select: { name: true } } } });
  if (!sub) throw new AppError("Sub-category not found", 404);
  return sub;
};
const renameSub = async (categoryId: string, subId: string, name: string) => {
  const sub = await findSub(categoryId, subId);
  const clash = await prisma.subCategory.findFirst({ where: { categoryId, NOT: { id: subId }, name: { equals: name, mode: "insensitive" } } });
  if (clash) throw new AppError("This sub-category already exists", 409);
  return { before: sub.name, sub: await prisma.subCategory.update({ where: { id: subId }, data: { name } }), categoryName: sub.category.name };
};
const removeSub = async (categoryId: string, subId: string) => {
  const sub = await findSub(categoryId, subId);
  await prisma.subCategory.delete({ where: { id: subId } });
  return { sub, categoryName: sub.category.name };
};

/* -------------------------------- requests -------------------------------- */
const requestInclude = {
  provider: { select: { id: true, name: true, email: true } },
  targetCategory: { select: { id: true, name: true } },
} satisfies Prisma.CategoryRequestInclude;

const createRequest = async (
  providerId: string,
  input: {
    name: string;
    reason: string;
    targetCategoryId?: string;
    image?: string | null;
    icon?: string | null;
    suggestedSubCategories?: string[];
    suggestedItems?: SubInput[];
  },
) => {
  if (input.targetCategoryId) {
    const target = await prisma.category.findFirst({ where: { id: input.targetCategoryId, status: "ACTIVE" }, select: { id: true, name: true } });
    if (!target) throw new AppError("Category not found", 404);
    const exists = await prisma.subCategory.findFirst({ where: { categoryId: target.id, name: { equals: input.name, mode: "insensitive" } }, select: { id: true } });
    if (exists) throw new AppError(`This service type already exists under "${target.name}".`, 409);
    const dup = await prisma.categoryRequest.findFirst({
      where: { providerId, status: "PENDING", targetCategoryId: target.id, name: { equals: input.name, mode: "insensitive" } },
      select: { id: true },
    });
    if (dup) throw new AppError("You already requested this service type. We will review it soon.", 409);
    return prisma.categoryRequest.create({
      data: { providerId, name: input.name, reason: input.reason, targetCategoryId: target.id, image: input.image ?? null, icon: input.icon ?? null },
      include: requestInclude,
    });
  }

  const exists = await prisma.category.findFirst({ where: { name: { equals: input.name, mode: "insensitive" } }, select: { id: true } });
  if (exists) throw new AppError("This category already exists — you can use it right away.", 409);
  const dup = await prisma.categoryRequest.findFirst({
    where: { providerId, status: "PENDING", targetCategoryId: null, name: { equals: input.name, mode: "insensitive" } },
    select: { id: true },
  });
  if (dup) throw new AppError("You already requested this category. We will review it soon.", 409);
  const items = normalizeSubs(input.suggestedItems?.length ? input.suggestedItems : (input.suggestedSubCategories ?? []));
  return prisma.categoryRequest.create({
    data: {
      providerId,
      name: input.name,
      reason: input.reason,
      image: input.image ?? null,
      suggestedSubCategories: items.map((i) => i.name),
      suggestedItems: items.length ? (items as unknown as Prisma.InputJsonValue) : undefined,
    },
    include: requestInclude,
  });
};

const listMyRequests = (providerId: string) =>
  prisma.categoryRequest.findMany({ where: { providerId }, orderBy: { createdAt: "desc" }, take: 100, include: requestInclude });

const listRequests = async (q: RequestListQuery) => {
  const pagination = getPagination(q);
  const where: Prisma.CategoryRequestWhereInput = q.status ? { status: q.status } : {};
  const [items, total] = await Promise.all([
    prisma.categoryRequest.findMany({ where, include: requestInclude, orderBy: { createdAt: "desc" }, skip: pagination.skip, take: pagination.take }),
    prisma.categoryRequest.count({ where }),
  ]);
  return { items, meta: paginationMeta(pagination, total) };
};

const reviewRequest = async (id: string, reviewerId: string, input: { decision: "approve" | "reject"; note?: string; name?: string }) => {
  const req = await prisma.categoryRequest.findUnique({ where: { id } });
  if (!req) throw new AppError("Request not found", 404);
  if (req.status !== "PENDING") throw new AppError("This request has already been reviewed", 409);

  if (input.decision === "reject") {
    const row = await prisma.categoryRequest.update({ where: { id }, data: { status: "REJECTED", reviewedBy: reviewerId, reviewNote: input.note, reviewedAt: new Date() }, include: requestInclude });
    return { request: row, category: null };
  }

  const name = input.name ?? req.name;
  // Sub-category (service type) request under an existing category
  if (req.targetCategoryId) {
    return prisma.$transaction(async (tx) => {
      const target = await tx.category.findUnique({ where: { id: req.targetCategoryId! }, select: { id: true } });
      if (!target) throw new AppError("Target category no longer exists", 404);
      const existingSub = await tx.subCategory.findFirst({ where: { categoryId: target.id, name: { equals: name, mode: "insensitive" } } });
      if (!existingSub) {
        const max = (await tx.subCategory.aggregate({ where: { categoryId: target.id }, _max: { sortOrder: true } }))._max.sortOrder ?? -1;
        const desc = (req.reason ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);
        await tx.subCategory.create({ data: { categoryId: target.id, name, description: desc, icon: req.icon ?? null, image: req.image ?? null, sortOrder: max + 1 } });
      }
      const category = await tx.category.findUniqueOrThrow({ where: { id: target.id }, include });
      const row = await tx.categoryRequest.update({
        where: { id }, include: requestInclude,
        data: { status: "APPROVED", reviewedBy: reviewerId, reviewNote: input.note, reviewedAt: new Date(), categoryId: category.id },
      });
      return { request: row, category: toCategoryDto(category) };
    });
  }

  const requestedSubs = normalizeSubs(
    Array.isArray(req.suggestedItems) && req.suggestedItems.length
      ? (req.suggestedItems as unknown as SubInput[])
      : req.suggestedSubCategories,
  );

  // Approving creates the real category (or links an identical one that appeared meanwhile) — atomically with the status change.
  return prisma.$transaction(async (tx) => {
    let category = await tx.category.findFirst({ where: { name: { equals: name, mode: "insensitive" } }, include });
    if (!category) {
      let slug = slugify(name);
      for (let i = 2; await tx.category.findFirst({ where: { slug }, select: { id: true } }); i++) slug = `${slugify(name)}-${i}`;
      const max = (await tx.category.aggregate({ _max: { sortOrder: true } }))._max.sortOrder ?? -1;
      category = await tx.category.create({
        data: {
          name, slug, description: req.reason ?? "", image: req.image ?? null, status: "ACTIVE", sortOrder: max + 1,
          subCategories: requestedSubs.length
            ? { create: requestedSubs.map((sub, i) => ({ name: sub.name, description: sub.description ?? "", icon: sub.icon ?? null, image: sub.image ?? null, sortOrder: i })) }
            : undefined,
        },
        include,
      });
    }
    const row = await tx.categoryRequest.update({
      where: { id }, include: requestInclude,
      data: { status: "APPROVED", reviewedBy: reviewerId, reviewNote: input.note, reviewedAt: new Date(), categoryId: category.id },
    });
    return { request: row, category: toCategoryDto(category) };
  });
};

/* -------------------------------- provider -------------------------------- */
const listForProvider = async (providerId: string) => {
  const [cats, prefs] = await Promise.all([
    prisma.category.findMany({ where: { status: "ACTIVE" }, include, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    prisma.providerCategory.findMany({ where: { providerId } }),
  ]);
  const off = new Set(prefs.filter((p) => !p.enabled).map((p) => p.categoryId));
  return cats.map((c) => ({ ...toCategoryDto(c), enabled: !off.has(c.id) }));
};

/** `enabled` omitted → flip the current state. */
const toggleForProvider = async (providerId: string, categoryId: string, enabled?: boolean) => {
  const cat = await prisma.category.findFirst({ where: { id: categoryId, status: "ACTIVE" }, select: { id: true, name: true } });
  if (!cat) throw new AppError("Category not found", 404);
  const pref = await prisma.providerCategory.findUnique({ where: { providerId_categoryId: { providerId, categoryId } } });
  const next = enabled ?? !(pref?.enabled ?? true);
  await prisma.providerCategory.upsert({
    where: { providerId_categoryId: { providerId, categoryId } },
    create: { providerId, categoryId, enabled: next }, update: { enabled: next },
  });
  return { id: cat.id, name: cat.name, enabled: next };
};

/* ------------------------- used by the Service module ------------------------ */
/** A provider may attach a service only to an ACTIVE category they have not switched off; the sub-category must belong to it. */
export const assertCategoryUsable = async (providerId: string, categoryId: string, subCategoryId?: string | null) => {
  const cat = await prisma.category.findUnique({ where: { id: categoryId }, select: { status: true, name: true } });
  if (!cat || cat.status !== "ACTIVE") throw new AppError("This category is not available", 400);
  const pref = await prisma.providerCategory.findUnique({ where: { providerId_categoryId: { providerId, categoryId } }, select: { enabled: true } });
  if (pref && !pref.enabled) throw new AppError(`You turned off "${cat.name}". Turn it on in Categories to add services to it.`, 400);
  if (subCategoryId && !(await prisma.subCategory.findFirst({ where: { id: subCategoryId, categoryId }, select: { id: true } }))) {
    throw new AppError("The sub-category does not belong to this category", 400);
  }
};

/** Commission rate in percent: rule(provider+category) ▶ rule(provider) ▶ rule(category) ▶ category rate ▶ platform default. See `resolveCommission` (Phase 7). */
export const getCommissionRate = async (categoryId?: string | null, providerId?: string | null): Promise<number> =>
  (await resolveCommission(categoryId, providerId)).rate;

export const categoriesService = {
  listPublic, getPublic, list, get, create, update, setStatus, remove, reorder, uploadImage, addSub, renameSub, removeSub,
  createRequest, listMyRequests, listRequests, reviewRequest, listForProvider, toggleForProvider,
};
