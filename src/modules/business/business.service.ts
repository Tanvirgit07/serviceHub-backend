import { randomBytes } from "node:crypto";
import { env } from "../../config/env.js";
import { enqueueEmail } from "../notifications/outbox.js";
import { notifyVerificationQueued } from "./business.notify.js";
import { assertWithinPlan } from "../subscriptions/plan.shared.js";
import type { Prisma, StaffMember, StaffPayType, StaffRole } from "../../generated/prisma/client.js";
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
  const b = await prisma.businessProfile.findUnique({ where: { accountId }, select: { id: true, businessName: true, status: true, logoUrl: true, coverUrl: true } });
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
type StaffInput = Partial<{
  name: string;
  role: StaffRole;
  skills: string[];
  phone: string | null;
  email: string | null;
  status: "ACTIVE" | "ON_LEAVE" | "INACTIVE";
  payType: StaffPayType;
  payAmount: number;
  avatarUrl: string | null;
}>;

const staffInviteUrl = (token: string) => `${env.appUrl}/invite/staff?token=${token}`;

const toStaffDto = (s: StaffMember) => ({
  id: s.id,
  businessId: s.businessId,
  accountId: s.accountId,
  name: s.name,
  role: s.role,
  skills: s.skills,
  phone: s.phone,
  email: s.email,
  status: s.status,
  payType: s.payType,
  payAmount: Number(s.payAmount),
  avatarUrl: s.avatarUrl,
  accountLinked: Boolean(s.accountId),
  invitePending: Boolean(s.inviteToken && s.inviteExpiresAt && s.inviteExpiresAt > new Date()),
  inviteUrl: s.inviteToken && s.inviteExpiresAt && s.inviteExpiresAt > new Date() ? staffInviteUrl(s.inviteToken) : null,
  invitedAt: s.invitedAt,
  joinedAt: s.joinedAt,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});

export const assertSingleActiveCompany = async (email: string | null | undefined, businessId: string, excludeStaffId?: string) => {
  const clean = email?.trim().toLowerCase();
  if (!clean) return;
  const activeElsewhere = await prisma.staffMember.findFirst({
    where: {
      email: { equals: clean, mode: "insensitive" },
      status: "ACTIVE",
      businessId: { not: businessId },
      ...(excludeStaffId ? { id: { not: excludeStaffId } } : {}),
    },
    select: { business: { select: { businessName: true } } },
  });
  if (activeElsewhere) {
    throw new AppError(`This person is already active with ${activeElsewhere.business.businessName}. They must be set to INACTIVE there first.`, 409);
  }
};

const listStaff = async (accountId: string) => {
  const rows = await prisma.staffMember.findMany({ where: { business: { accountId } }, orderBy: [{ status: "asc" }, { name: "asc" }] });
  return rows.map(toStaffDto);
};

const createStaff = async (accountId: string, input: StaffInput & { name: string; role: StaffRole }) => {
  const biz = await requireOwn(accountId);
  await assertWithinPlan(accountId, "staff"); // Phase 11: plan limit on team members
  const status = input.status ?? "ACTIVE";
  if (status === "ACTIVE") await assertSingleActiveCompany(input.email, biz.id);

  const inviteToken = input.email?.trim() ? randomBytes(24).toString("hex") : null;
  const inviteExpiresAt = inviteToken ? new Date(Date.now() + 7 * 24 * 60 * 60_000) : null;

  const created = await prisma.staffMember.create({
    data: {
      businessId: biz.id,
      name: input.name.trim(),
      role: input.role,
      skills: input.skills ?? [],
      phone: input.phone?.trim() || null,
      email: input.email?.trim().toLowerCase() || null,
      status,
      payType: input.payType ?? "FIXED_MONTHLY",
      payAmount: input.payAmount ?? 0,
      avatarUrl: input.avatarUrl ?? null,
      inviteToken,
      inviteExpiresAt,
      invitedAt: inviteToken ? new Date() : null,
    },
  });

  if (inviteToken && created.email) {
    const link = staffInviteUrl(inviteToken);
    await enqueueEmail({
      to: created.email,
      subject: `You're invited to join ${biz.businessName} on ServiceHub`,
      body: `Hi ${created.name},\n\n${biz.businessName} added you to their team on ServiceHub.\n\nSet your password and open your Staff Portal here:\n${link}\n\nThis link expires in 7 days.\n\n— ServiceHub`,
    }).catch(() => undefined);
  }

  return toStaffDto(created);
};

const findStaff = async (accountId: string, id: string) => {
  const s = await prisma.staffMember.findFirst({ where: { id, business: { accountId } }, include: { business: { select: { id: true, businessName: true } } } }); // ownership is part of the query
  if (!s) throw new AppError("Staff member not found", 404);
  return s;
};

const updateStaff = async (accountId: string, id: string, input: StaffInput) => {
  const current = await findStaff(accountId, id);
  const nextStatus = input.status ?? current.status;
  const nextEmail = input.email !== undefined ? input.email?.trim().toLowerCase() || null : current.email;
  if (nextStatus === "ACTIVE") await assertSingleActiveCompany(nextEmail, current.businessId, current.id);

  const updated = await prisma.staffMember.update({
    where: { id },
    data: {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.skills !== undefined ? { skills: input.skills } : {}),
      ...(input.phone !== undefined ? { phone: input.phone?.trim() || null } : {}),
      ...(input.email !== undefined ? { email: nextEmail } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.payType !== undefined ? { payType: input.payType } : {}),
      ...(input.payAmount !== undefined ? { payAmount: input.payAmount } : {}),
      ...(input.avatarUrl !== undefined ? { avatarUrl: input.avatarUrl } : {}),
    },
  });
  return toStaffDto(updated);
};

const deleteStaff = async (accountId: string, id: string) => { await findStaff(accountId, id); await prisma.staffMember.delete({ where: { id } }); };

const sendStaffInvite = async (accountId: string, id: string) => {
  const staff = await findStaff(accountId, id);
  if (!staff.email) throw new AppError("Add an email address to this staff member before sending an invite.", 400);
  if (staff.accountId) throw new AppError("This staff member has already linked their account.", 409);

  const inviteToken = randomBytes(24).toString("hex");
  const inviteExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60_000);
  await prisma.staffMember.update({
    where: { id: staff.id },
    data: { inviteToken, inviteExpiresAt, invitedAt: new Date() },
  });

  const inviteUrl = staffInviteUrl(inviteToken);
  await enqueueEmail({
    to: staff.email,
    subject: `You're invited to join ${staff.business.businessName} on ServiceHub`,
    body: `Hi ${staff.name},\n\nOpen this link to activate your Staff Portal account for ${staff.business.businessName}:\n${inviteUrl}\n\nThis link expires in 7 days.\n\n— ServiceHub`,
  }).catch(() => undefined);

  return { inviteToken, inviteUrl, expiresAt: inviteExpiresAt };
};

const getPayrollSummary = async (accountId: string) => {
  const biz = await requireOwn(accountId);
  const [staffRows, ledgerAgg, completedCounts] = await Promise.all([
    prisma.staffMember.findMany({ where: { businessId: biz.id }, orderBy: [{ status: "asc" }, { name: "asc" }] }),
    prisma.staffLedgerEntry.groupBy({
      by: ["staffId", "status"],
      where: { businessId: biz.id },
      _sum: { amount: true },
    }),
    prisma.order.groupBy({
      by: ["assignedStaffId"],
      where: { providerId: accountId, status: "COMPLETED", assignedStaffId: { not: null } },
      _count: { _all: true },
    }),
  ]);

  const byStaff = new Map<string, { unpaid: number; paid: number }>();
  for (const row of ledgerAgg) {
    const cur = byStaff.get(row.staffId) ?? { unpaid: 0, paid: 0 };
    const amt = Number(row._sum.amount ?? 0);
    if (row.status === "UNPAID") cur.unpaid += amt;
    else cur.paid += amt;
    byStaff.set(row.staffId, cur);
  }
  const jobMap = new Map(completedCounts.map((c) => [c.assignedStaffId!, c._count._all]));

  return staffRows.map((s) => {
    const totals = byStaff.get(s.id) ?? { unpaid: 0, paid: 0 };
    return {
      ...toStaffDto(s),
      unpaidAmount: Number(totals.unpaid.toFixed(2)),
      paidAmount: Number(totals.paid.toFixed(2)),
      completedJobs: jobMap.get(s.id) ?? 0,
    };
  });
};

const getStaffLedger = async (accountId: string, id: string) => {
  const staff = await findStaff(accountId, id);
  const entries = await prisma.staffLedgerEntry.findMany({
    where: { staffId: staff.id },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return entries.map((e) => ({ ...e, amount: Number(e.amount) }));
};

const recordStaffPayout = async (
  accountId: string,
  id: string,
  input: { mode: "SETTLE_EARNINGS" | "SALARY" | "BONUS"; amount?: number; note?: string },
) => {
  const staff = await findStaff(accountId, id);
  const now = new Date();
  if (input.mode === "SETTLE_EARNINGS") {
    const unpaid = await prisma.staffLedgerEntry.findMany({
      where: { staffId: staff.id, status: "UNPAID" },
      select: { id: true, amount: true },
    });
    if (!unpaid.length) throw new AppError("No unpaid earnings to settle for this staff member.", 409);
    const total = unpaid.reduce((s, e) => s + Number(e.amount), 0);
    await prisma.staffLedgerEntry.updateMany({
      where: { staffId: staff.id, status: "UNPAID" },
      data: { status: "PAID", paidAt: now },
    });
    return { settledCount: unpaid.length, total: Number(total.toFixed(2)) };
  }

  const entry = await prisma.staffLedgerEntry.create({
    data: {
      staffId: staff.id,
      businessId: staff.businessId,
      type: input.mode,
      amount: input.amount ?? 0,
      status: "PAID",
      paidAt: now,
      note: input.note?.trim() || `${input.mode === "SALARY" ? "Salary" : "Bonus"} paid by agency`,
    },
  });
  return { ...entry, amount: Number(entry.amount) };
};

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
  listStaff, createStaff, updateStaff, deleteStaff, sendStaffInvite, getPayrollSummary, getStaffLedger, recordStaffPayout, getPublicProfile,
};
