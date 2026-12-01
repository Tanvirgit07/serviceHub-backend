import { notifyServiceSubmitted } from "./service.notify.js";
import { assertWithinPlan } from "../subscriptions/plan.shared.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { assertUploadConfigured } from "../../utils/cloudinaryGuard.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { isBusinessVerified } from "../business/business.service.js";
import { assertCategoryUsable } from "../categories/categories.service.js";
import { detailInclude, publicWhere, statusAfterMaterialEdit, toItemDto, itemInclude, toOwnerDto } from "./service.shared.js";
import { MAX_IMAGES, type CreateServiceDto, type GetAllServicesQueryDto, type HighlightInput, type ProviderServiceQuery, type UpdateServiceDto } from "./service.validation.js";

export const NOT_VERIFIED_MESSAGE = "Your business must be verified before you can publish services. Finish the verification and submit the service again.";
const SUSPENDED_MESSAGE = "This service was suspended by our moderation team, so it cannot be edited. Please contact support.";

/** Best-effort removal of an uploaded asset; a leftover file is harmless, so this never throws. */
const dropAsset = async (publicId: string | null | undefined) => {
  if (!publicId) return;
  try { const { deleteImage } = await import("../../utils/imageUpload.js"); await deleteImage(publicId); } catch { /* ignore */ }
};

/** Ownership is part of the query, so another provider's service is simply "not found" (no IDOR, no id probing). */
const loadOwned = async (providerId: string, id: string) => {
  const s = await prisma.service.findFirst({ where: { id, providerId, deletedAt: null }, include: detailInclude });
  if (!s) throw new AppError("Service not found", 404);
  return s;
};
const reload = async (id: string) => toOwnerDto(await prisma.service.findUniqueOrThrow({ where: { id }, include: detailInclude }));

const highlightRows = (list: HighlightInput[]) => list.map((h, i) => ({ type: h.type, text: h.text, sortOrder: i }));

/* ----------------------------------- create ----------------------------------- */
const createService = async (providerId: string, data: CreateServiceDto) => {
  await assertWithinPlan(providerId, "services"); // Phase 11: the provider's plan limits how many services exist
  await assertCategoryUsable(providerId, data.categoryId, data.subCategoryId);
  // Only a verified business may publish: everyone else keeps their service as a private draft.
  const verified = await isBusinessVerified(providerId);
  const status = verified && !data.draft ? "PENDING_APPROVAL" : "DRAFT";
  const created = await prisma.service.create({
    data: {
      providerId, title: data.title, description: data.description, price: data.price,
      ...(data.staffCommissionPercent !== undefined ? { staffCommissionPercent: data.staffCommissionPercent } : {}),
      availability: data.availability,
      categoryId: data.categoryId, subCategoryId: data.subCategoryId, duration: data.duration ?? null,
      status, submittedAt: status === "PENDING_APPROVAL" ? new Date() : null,
      highlights: data.highlights?.length ? { create: highlightRows(data.highlights) } : undefined,
    },
    select: { id: true },
  });
  if (status === "PENDING_APPROVAL") await notifyServiceSubmitted(data.title);
  return { service: await reload(created.id), status, verified };
};

/* ----------------------------------- update ----------------------------------- */
const updateService = async (providerId: string, id: string, data: UpdateServiceDto) => {
  const current = await loadOwned(providerId, id);
  if (current.status === "SUSPENDED") throw new AppError(SUSPENDED_MESSAGE, 409);

  const categoryChanged = data.categoryId !== undefined && data.categoryId !== current.categoryId;
  const subChanged = data.subCategoryId !== undefined && data.subCategoryId !== current.subCategoryId;
  // validate the category only when the request changes it (keeps old services editable if their category was disabled later)
  if (categoryChanged || subChanged) {
    const categoryId = data.categoryId ?? current.categoryId;
    if (!categoryId) throw new AppError("Choose a category for the sub-category", 400);
    if (categoryChanged && data.subCategoryId === undefined) throw new AppError("Choose a sub-category of the new category", 400);
    await assertCategoryUsable(providerId, categoryId, data.subCategoryId ?? current.subCategoryId);
  }

  const material =
    (data.title !== undefined && data.title !== current.title) ||
    (data.description !== undefined && data.description !== current.description) ||
    (data.price !== undefined && data.price !== Number(current.price)) ||
    categoryChanged || subChanged;
  const status = material ? statusAfterMaterialEdit(current.status, await isBusinessVerified(providerId)) : current.status;

  await prisma.$transaction(async (tx) => {
    await tx.service.update({
      where: { id },
      data: {
        title: data.title, description: data.description, price: data.price,
        ...(data.staffCommissionPercent !== undefined ? { staffCommissionPercent: data.staffCommissionPercent } : {}),
        availability: data.availability, duration: data.duration,
        categoryId: data.categoryId,
        // switching the category drops the old sub-category unless a new one is sent
        subCategoryId: data.subCategoryId,
        status,
        ...(status !== current.status && status === "PENDING_APPROVAL" ? { submittedAt: new Date() } : {}),
      },
    });
    if (data.highlights) {
      await tx.serviceHighlight.deleteMany({ where: { serviceId: id } });
      if (data.highlights.length) await tx.serviceHighlight.createMany({ data: highlightRows(data.highlights).map((h) => ({ ...h, serviceId: id })) });
    }
  });
  return { service: await reload(id), sentBackToReview: status !== current.status, status };
};

const setAvailability = async (providerId: string, id: string, availability: boolean) => {
  await loadOwned(providerId, id);
  await prisma.service.update({ where: { id }, data: { availability } });
  return reload(id);
};

/** DRAFT → PENDING_APPROVAL. Unverified businesses cannot publish. */
const submitService = async (providerId: string, id: string) => {
  const current = await loadOwned(providerId, id);
  if (current.status !== "DRAFT") throw new AppError(`Only draft services can be submitted (this one is ${current.status.toLowerCase().replace("_", " ")}).`, 409);
  if (!(await isBusinessVerified(providerId))) throw new AppError(NOT_VERIFIED_MESSAGE, 403);
  if (!current.categoryId) throw new AppError("Choose a category before submitting this service.", 400);
  await prisma.service.update({ where: { id }, data: { status: "PENDING_APPROVAL", submittedAt: new Date(), flagReason: null, flagType: null } });
  await notifyServiceSubmitted(current.title);
  return reload(id);
};

/** Soft delete: the row stays for order history, but disappears everywhere. */
const deleteService = async (providerId: string, id: string) => {
  await loadOwned(providerId, id);
  const active = await prisma.order.count({ where: { serviceId: id, status: { in: ["PENDING", "CONFIRMED"] } } });
  if (active > 0) throw new AppError(`${active} open order(s) use this service. Finish or cancel them first.`, 409);
  const dto = await reload(id);
  await prisma.service.update({ where: { id }, data: { deletedAt: new Date(), isFeatured: false } });
  return dto;
};

/* ------------------------------------ reads ------------------------------------ */
const getOwn = async (providerId: string, id: string) => toOwnerDto(await loadOwned(providerId, id));

const listOwn = async (providerId: string, q: ProviderServiceQuery) => {
  const pagination = getPagination(q);
  const where: Prisma.ServiceWhereInput = {
    providerId, deletedAt: null,
    ...(q.status ? { status: q.status } : {}),
    ...(q.categoryId ? { categoryId: q.categoryId } : {}),
    ...(q.search ? { title: { contains: q.search, mode: "insensitive" as const } } : {}),
  };
  const [rows, total, counts] = await Promise.all([
    prisma.service.findMany({ where, include: detailInclude, orderBy: [{ [q.sortBy]: q.sortOrder }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.service.count({ where }),
    prisma.service.groupBy({ by: ["status"], where: { providerId, deletedAt: null }, _count: { _all: true } }),
  ]);
  return { items: rows.map(toOwnerDto), meta: { ...paginationMeta(pagination, total), counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])) } };
};

/** Legacy GET /service/my-services: a plain array, newest first. */
const listOwnAll = async (providerId: string) =>
  (await prisma.service.findMany({ where: { providerId, deletedAt: null }, include: detailInclude, orderBy: { createAt: "desc" } })).map(toOwnerDto);

/** Legacy GET /service/all-services: public services only (it used to leak drafts), same filters as before. */
const listPublicLegacy = async (q: GetAllServicesQueryDto) => {
  const rows = await prisma.service.findMany({
    where: {
      ...publicWhere(false),
      ...(q.search ? { OR: [{ title: { contains: q.search, mode: "insensitive" as const } }, { description: { contains: q.search, mode: "insensitive" as const } }] } : {}),
      ...(q.minPrice !== undefined || q.maxPrice !== undefined ? { price: { gte: q.minPrice, lte: q.maxPrice } } : {}),
      ...(q.availability !== undefined ? { availability: q.availability } : {}),
    },
    include: itemInclude,
    orderBy: { createAt: "desc" },
  });
  const full = await prisma.service.findMany({ where: { id: { in: rows.map((r) => r.id) } }, select: { id: true, description: true, providerId: true, categoryId: true, subCategoryId: true, updatedAt: true } });
  const byId = new Map(full.map((f) => [f.id, f]));
  return rows.map((r) => ({ ...toItemDto(r), ...byId.get(r.id), createAt: r.createAt }));
};

/* ------------------------------------ images ------------------------------------ */
interface StoredImage { url: string; publicId: string }

/**
 * The database half of an image upload (separate from Cloudinary so it can be tested without credentials).
 * Adding an image to a PUBLISHED service sends it back for review.
 */
export const recordImages = async (providerId: string, id: string, files: StoredImage[]) => {
  const verified = await isBusinessVerified(providerId);
  await prisma.$transaction(async (tx) => {
    const s = await tx.service.findFirst({ where: { id, providerId, deletedAt: null }, select: { status: true, images: { select: { sortOrder: true } } } });
    if (!s) throw new AppError("Service not found", 404);
    if (s.status === "SUSPENDED") throw new AppError(SUSPENDED_MESSAGE, 409);
    if (s.images.length + files.length > MAX_IMAGES) throw new AppError(`A service can have at most ${MAX_IMAGES} images (it has ${s.images.length}).`, 400);
    const start = Math.max(-1, ...s.images.map((i) => i.sortOrder)) + 1;
    await tx.serviceImage.createMany({ data: files.map((f, i) => ({ serviceId: id, url: f.url, publicId: f.publicId, sortOrder: start + i })) });
    const next = statusAfterMaterialEdit(s.status, verified);
    if (next !== s.status) await tx.service.update({ where: { id }, data: { status: next, submittedAt: next === "PENDING_APPROVAL" ? new Date() : undefined } });
  });
  return reload(id);
};

const addImages = async (providerId: string, id: string, files: Express.Multer.File[]) => {
  const current = await loadOwned(providerId, id);
  if (current.status === "SUSPENDED") throw new AppError(SUSPENDED_MESSAGE, 409);
  if (!files.length) throw new AppError("Please choose at least one image", 400);
  if (current.images.length + files.length > MAX_IMAGES) throw new AppError(`A service can have at most ${MAX_IMAGES} images (it has ${current.images.length}).`, 400);
  assertUploadConfigured();
  const { uploadImages, cleanupImages } = await import("../../utils/imageUpload.js");
  const uploaded = await uploadImages(files, "servicehub/services");
  try {
    return await recordImages(providerId, id, uploaded);
  } catch (e) {
    await cleanupImages(uploaded); // DB failed after the upload → do not leave orphan files
    throw e;
  }
};

const removeImage = async (providerId: string, id: string, imageId: string) => {
  const current = await loadOwned(providerId, id);
  if (current.status === "SUSPENDED") throw new AppError(SUSPENDED_MESSAGE, 409);
  const image = current.images.find((i) => i.id === imageId);
  if (!image) throw new AppError("Image not found", 404);
  const next = statusAfterMaterialEdit(current.status, await isBusinessVerified(providerId));
  await prisma.$transaction(async (tx) => {
    await tx.serviceImage.delete({ where: { id: imageId } });
    if (next !== current.status) await tx.service.update({ where: { id }, data: { status: next, submittedAt: next === "PENDING_APPROVAL" ? new Date() : undefined } });
  });
  void dropAsset(image.publicId);
  return reload(id);
};

/** Reordering is cosmetic (no new review). The list must contain every current image exactly once. */
const reorderImages = async (providerId: string, id: string, imageIds: string[]) => {
  const current = await loadOwned(providerId, id);
  const have = new Set(current.images.map((i) => i.id));
  if (imageIds.length !== have.size || new Set(imageIds).size !== imageIds.length || !imageIds.every((x) => have.has(x))) {
    throw new AppError("Send every image id of this service exactly once", 400);
  }
  await prisma.$transaction(imageIds.map((imageId, i) => prisma.serviceImage.update({ where: { id: imageId }, data: { sortOrder: i } })));
  return reload(id);
};

export const serviceService = {
  createService, updateService, setAvailability, submitService, deleteService, getOwn, listOwn, listOwnAll, listPublicLegacy,
  addImages, removeImage, reorderImages,
};
