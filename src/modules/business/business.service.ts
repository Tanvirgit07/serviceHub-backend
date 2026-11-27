import { notifyVerificationQueued } from "./business.notify.js";
import { assertWithinPlan } from "../subscriptions/plan.shared.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { assertUploadConfigured } from "../../utils/cloudinaryGuard.js";
import { publicWhere } from "../service/service.shared.js";
import { DEFAULT_BUSINESS_SETTINGS, type BusinessSettingsValue } from "./business.validation.js";

export const SUBMITTED_EVENT = "Submitted for verification";

/** Best-effort removal of an uploaded asset; a leftover file is harmless, so this never throws. */
const dropAsset = async (publicId: string | null | undefined) => {
  if (!publicId) return;
  try { const { deleteImage } = await import("../../utils/imageUpload.js"); await deleteImage(publicId); } catch { /* ignore */ }
};
/** Cloudinary public id of one of OUR image urls (so replaced logos/covers can be cleaned up). */
const publicIdOf = (url: string | null | undefined) => url?.match(/\/upload\/(?:v\d+\/)?(servicehub\/business\/[^./]+)\./)?.[1] ?? null;

export const addEvent = (
  tx: Prisma.TransactionClient | typeof prisma,
  businessId: string,
  e: { title: string; byId?: string | null; byName: string; note?: string; tone?: "INFO" | "SUCCESS" | "WARNING" | "DANGER" },
) => tx.verificationEvent.create({ data: { businessId, title: e.title, byId: e.byId ?? null, byName: e.byName, note: e.note ?? "", tone: e.tone ?? "INFO" } });

/* ----------------------------------- DTOs ----------------------------------- */
const ownerInclude = {
  category: { select: { id: true, name: true, slug: true } },
  documents: { orderBy: { uploadedAt: "desc" as const } },
  events: { orderBy: { createdAt: "desc" as const }, take: 50 },
  _count: { select: { staff: true } },
} satisfies Prisma.BusinessProfileInclude;
type OwnerRow = Prisma.BusinessProfileGetPayload<{ include: typeof ownerInclude }>;

export const toDocumentDto = (d: OwnerRow["documents"][number]) => ({
  id: d.id, type: d.type, fileName: d.fileName, fileUrl: d.fileUrl, mimeType: d.mimeType, size: d.size, status: d.status, uploadedAt: d.uploadedAt,
});
export const toEventDto = (e: OwnerRow["events"][number]) => ({ id: e.id, title: e.title, by: e.byName, note: e.note, tone: e.tone, createdAt: e.createdAt });

/** Everything the provider may see about their own business (never the internal admin note). */
export const toOwnerDto = (b: OwnerRow) => ({
  id: b.id, businessType: b.businessType, businessName: b.businessName, description: b.description ?? "", phone: b.phone, address: b.address, city: b.city,
  nidNumber: b.nidNumber, tradeLicenseNumber: b.tradeLicenseNumber,
  category: b.category, employees: b.employees, experienceYears: b.experienceYears, logoUrl: b.logoUrl, coverUrl: b.coverUrl,
  serviceAreas: b.serviceAreas, isAcceptingOrders: b.isAcceptingOrders, status: b.status, verifiedAt: b.verifiedAt, staffCount: b._count.staff,
  documents: b.documents.map(toDocumentDto), history: b.events.map(toEventDto), createdAt: b.createAt, updatedAt: b.updateAt,
});

const getOwnRow = async (accountId: string) => {
  const b = await prisma.businessProfile.findUnique({ where: { accountId }, include: ownerInclude });
  if (!b) throw new AppError("Create your business profile first.", 404);
  return b;
};
const requireOwn = async (accountId: string) => {
  const b = await prisma.businessProfile.findUnique({ where: { accountId }, select: { id: true, status: true, logoUrl: true, coverUrl: true } });
  if (!b) throw new AppError("Create your business profile first.", 404);
  return b;
};

const assertCategory = async (categoryId: string | null | undefined) => {
  if (!categoryId) return;
  const c = await prisma.category.findUnique({ where: { id: categoryId }, select: { status: true } });
  if (!c || c.status !== "ACTIVE") throw new AppError("This category is not available", 400);
};

/* ---------------------------------- profile ---------------------------------- */
type ProfileInput = Partial<{
  businessType: "INDIVIDUAL" | "COMPANY";
  businessName: string; description: string | null; phone: string; address: string;
  nidNumber: string | null; tradeLicenseNumber: string | null;
  categoryId: string | null; city: string | null;
  employees: number | null; experienceYears: number | null; serviceAreas: string[]; isAcceptingOrders: boolean;
}>;

const getProfile = async (accountId: string) => {
  const b = await prisma.businessProfile.findUnique({ where: { accountId }, include: ownerInclude });
  return b ? toOwnerDto(b) : null; // null = not created yet (the UI shows the onboarding form)
};

/** Create on first save (needs name, phone, address) — afterwards a partial update. */
const saveProfile = async (accountId: string, ownerName: string, input: ProfileInput) => {
  await assertCategory(input.categoryId);
  const existing = await prisma.businessProfile.findUnique({ where: { accountId }, select: { id: true } });
  if (existing) {
    await prisma.businessProfile.update({ where: { accountId }, data: input });
  } else {
    if (!input.businessName || !input.phone || !input.address) throw new AppError("Business name, phone and address are required to register your business.", 400);
    await prisma.$transaction(async (tx) => {
      const created = await tx.businessProfile.create({ data: { ...input, businessName: input.businessName!, phone: input.phone!, address: input.address!, accountId } });
      await addEvent(tx, created.id, { title: SUBMITTED_EVENT, byId: accountId, byName: ownerName, note: "<p>Business registered. Upload your documents so we can verify it.</p>" });
    });
  }
  return toOwnerDto(await getOwnRow(accountId));
};

const uploadBusinessImage = async (accountId: string, file: Express.Multer.File, field: "logoUrl" | "coverUrl") => {
  const biz = await requireOwn(accountId);
  assertUploadConfigured();
  const { uploadImage } = await import("../../utils/imageUpload.js");
  const { url } = await uploadImage(file, "servicehub/business");
  await prisma.businessProfile.update({ where: { id: biz.id }, data: { [field]: url } });
  void dropAsset(publicIdOf(biz[field]));
  return { [field]: url } as Record<typeof field, string>;
};

/* --------------------------------- documents --------------------------------- */
/**
 * Re-uploading puts the business back in the review queue (roadmap rule):
 *  - REJECTED → PENDING (the provider fixed what we asked for)
 *  - VERIFIED → PENDING when an existing document is REPLACED
 *  - SUSPENDED stays suspended (only an admin lifts it)
 */
type DocType = "TRADE_LICENSE" | "NID" | "TIN" | "OTHER";
interface StoredFile { url: string; publicId: string; bytes: number; fileName: string; mimeType?: string }

/** The database half of an upload (separate from Cloudinary so it can be tested without credentials). */
export const recordDocument = async (accountId: string, ownerName: string, type: DocType, file: StoredFile) => {
  const biz = await requireOwn(accountId);
  const result = await prisma.$transaction(async (tx) => {
    const old = type === "OTHER" ? [] : await tx.businessDocument.findMany({ where: { businessId: biz.id, type } });
    if (old.length) await tx.businessDocument.deleteMany({ where: { id: { in: old.map((d) => d.id) } } });
    const doc = await tx.businessDocument.create({
      data: { businessId: biz.id, type, fileUrl: file.url, publicId: file.publicId, fileName: file.fileName.slice(0, 150), mimeType: file.mimeType, size: file.bytes },
    });
    const requeue = biz.status === "REJECTED" || (biz.status === "VERIFIED" && old.length > 0);
    if (requeue) {
      await tx.businessProfile.update({ where: { id: biz.id }, data: { status: "PENDING", verifiedAt: null } });
      await addEvent(tx, biz.id, { title: SUBMITTED_EVENT, byId: accountId, byName: ownerName, note: `<p>${type.replace("_", " ").toLowerCase()} uploaded again.</p>` });
    }
    return { document: toDocumentDto(doc), status: requeue ? ("PENDING" as const) : biz.status, replaced: old.map((d) => d.publicId) };
  });
  for (const id of result.replaced) void dropAsset(id); // only after the DB commit succeeded
  if (result.status === "PENDING") await notifyVerificationQueued(ownerName);
  return { document: result.document, status: result.status };
};

const addDocument = async (accountId: string, ownerName: string, type: DocType, file: Express.Multer.File) => {
  await requireOwn(accountId);
  assertUploadConfigured();
  const { uploadDocument } = await import("../../utils/documentUpload.js");
  const up = await uploadDocument(file, "servicehub/documents");
  try {
    return await recordDocument(accountId, ownerName, type, { url: up.url, publicId: up.publicId, bytes: up.bytes, fileName: file.originalname, mimeType: file.mimetype });
  } catch (e) {
    void dropAsset(up.publicId); // DB failed after the upload → do not leave an orphan file
    throw e;
  }
};

const removeDocument = async (accountId: string, documentId: string) => {
  const biz = await requireOwn(accountId);
  const doc = await prisma.businessDocument.findFirst({ where: { id: documentId, businessId: biz.id } });
  if (!doc) throw new AppError("Document not found", 404);
  await prisma.businessDocument.delete({ where: { id: doc.id } });
  void dropAsset(doc.publicId);
};

/* ---------------------------------- settings ---------------------------------- */
const getSettings = async (accountId: string): Promise<BusinessSettingsValue> => {
  const biz = await requireOwn(accountId);
  const row = await prisma.businessSettings.findUnique({ where: { businessId: biz.id } });
  return (row?.value as BusinessSettingsValue | undefined) ?? structuredClone(DEFAULT_BUSINESS_SETTINGS);
};
const saveSettings = async (accountId: string, value: BusinessSettingsValue) => {
  const biz = await requireOwn(accountId);
  await prisma.businessSettings.upsert({ where: { businessId: biz.id }, create: { businessId: biz.id, value }, update: { value } });
  return value;
};

/* ------------------------------------ staff ------------------------------------ */
type StaffInput = Partial<{ name: string; role: "MANAGER" | "TECHNICIAN" | "CLEANER" | "SUPPORT"; phone: string | null; email: string | null; status: "ACTIVE" | "ON_LEAVE" | "INACTIVE"; avatarUrl: string | null }>;
const listStaff = async (accountId: string) => prisma.staffMember.findMany({ where: { business: { accountId } }, orderBy: [{ status: "asc" }, { name: "asc" }] });
const createStaff = async (accountId: string, input: StaffInput & { name: string; role: "MANAGER" | "TECHNICIAN" | "CLEANER" | "SUPPORT" }) => {
  const biz = await requireOwn(accountId);
  await assertWithinPlan(accountId, "staff"); // Phase 11: plan limit on team members
  return prisma.staffMember.create({ data: { ...input, businessId: biz.id } });
};
const findStaff = async (accountId: string, id: string) => {
  const s = await prisma.staffMember.findFirst({ where: { id, business: { accountId } } }); // ownership is part of the query
  if (!s) throw new AppError("Staff member not found", 404);
  return s;
};
const updateStaff = async (accountId: string, id: string, input: StaffInput) => { await findStaff(accountId, id); return prisma.staffMember.update({ where: { id }, data: input }); };
const deleteStaff = async (accountId: string, id: string) => { await findStaff(accountId, id); await prisma.staffMember.delete({ where: { id } }); };

/* ------------------------------------ public ------------------------------------ */
/** Only VERIFIED businesses are public. `id` may be the business id or the owner's account id. */
const getPublicProfile = async (id: string) => {
  const b = await prisma.businessProfile.findFirst({
    where: { status: "VERIFIED", OR: [{ id }, { accountId: id }] },
    include: { category: { select: { id: true, name: true, slug: true } }, settings: true, account: { select: { id: true, createdAt: true } } },
  });
  if (!b) throw new AppError("Provider not found", 404);
  const services = await prisma.service.findMany({ where: { providerId: b.accountId, ...publicWhere(true) }, orderBy: { createAt: "desc" }, take: 12, select: { id: true, title: true, price: true, availability: true } });
  const hours = ((b.settings?.value as BusinessSettingsValue | undefined) ?? DEFAULT_BUSINESS_SETTINGS).hours;
  return {
    id: b.id, providerId: b.accountId, businessName: b.businessName, description: b.description ?? "", logoUrl: b.logoUrl, coverUrl: b.coverUrl,
    city: b.city, address: b.address, phone: b.phone, category: b.category, serviceAreas: b.serviceAreas, isAcceptingOrders: b.isAcceptingOrders,
    experienceYears: b.experienceYears, employees: b.employees, verified: true, verifiedAt: b.verifiedAt, memberSince: b.account.createdAt, hours,
    ratingAvg: Number(b.ratingAvg), ratingCount: b.ratingCount,
    services: services.map((s) => ({ ...s, price: Number(s.price) })),
  };
};

/** Phase 5 uses this: only verified businesses may publish services. */
export const isBusinessVerified = async (accountId: string) =>
  (await prisma.businessProfile.findUnique({ where: { accountId }, select: { status: true } }))?.status === "VERIFIED";

export const businessService = {
  getProfile, saveProfile, uploadBusinessImage, addDocument, removeDocument, getSettings, saveSettings,
  listStaff, createStaff, updateStaff, deleteStaff, getPublicProfile,
};
