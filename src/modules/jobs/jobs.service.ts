import { randomBytes } from "node:crypto";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import type { Prisma, StaffPayType, StaffRole } from "../../generated/prisma/client.js";
import { assertSingleActiveCompany } from "../business/business.service.js";
import { enqueueEmail } from "../notifications/outbox.js";
import { notify } from "../notifications/notify.js";
import { assertWithinPlan } from "../subscriptions/plan.shared.js";

const inviteUrlFor = (token: string) => `${env.appUrl}/invite/staff?token=${token}`;

const toJobDto = (j: {
  id: string; businessId: string; title: string; role: StaffRole; skills: string[];
  description: string; requirements: string; workAreas: string[]; payType: StaffPayType;
  payAmount: Prisma.Decimal; openings: number; filledCount: number; status: string;
  moderationNote: string | null; createdAt: Date; updatedAt: Date;
  business?: { id: string; businessName: string; logoUrl: string | null; city: string | null; ratingAvg: Prisma.Decimal; ratingCount: number };
  _count?: { applications: number };
}) => ({
  ...j,
  payAmount: Number(j.payAmount),
  remainingOpenings: Math.max(0, j.openings - j.filledCount),
  applicationsCount: j._count?.applications ?? undefined,
  business: j.business ? { ...j.business, ratingAvg: Number(j.business.ratingAvg) } : undefined,
});

/* ----------------------------------- public ---------------------------------- */
const listPublicJobs = async (q: { search?: string; role?: string; area?: string; page?: string; limit?: string }) => {
  const page = Math.max(1, Number(q.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(q.limit) || 12));
  const where: Prisma.StaffJobPostWhereInput = {
    status: "OPEN",
    business: { status: "VERIFIED", businessType: "COMPANY" },
    ...(q.role ? { role: q.role as StaffRole } : {}),
    ...(q.area?.trim() ? { workAreas: { has: q.area.trim() } } : {}),
    ...(q.search?.trim()
      ? {
          OR: [
            { title: { contains: q.search.trim(), mode: "insensitive" } },
            { description: { contains: q.search.trim(), mode: "insensitive" } },
            { business: { businessName: { contains: q.search.trim(), mode: "insensitive" } } },
          ],
        }
      : {}),
  };

  const [rows, total] = await Promise.all([
    prisma.staffJobPost.findMany({
      where,
      include: {
        business: { select: { id: true, businessName: true, logoUrl: true, city: true, ratingAvg: true, ratingCount: true } },
        _count: { select: { applications: true } },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.staffJobPost.count({ where }),
  ]);

  return {
    items: rows.map(toJobDto),
    meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
};

const getPublicJob = async (id: string) => {
  const job = await prisma.staffJobPost.findFirst({
    where: { id, status: "OPEN", business: { status: "VERIFIED", businessType: "COMPANY" } },
    include: {
      business: { select: { id: true, businessName: true, logoUrl: true, city: true, ratingAvg: true, ratingCount: true } },
      _count: { select: { applications: true } },
    },
  });
  if (!job) throw new AppError("Job circular not found or no longer open", 404);
  return toJobDto(job);
};

const applyToJob = async (
  jobId: string,
  input: {
    applicantName: string; phone: string; email: string; experienceYears: number;
    workAreas: string[]; skills: string[]; nidNumber?: string; coverNote: string; resumeUrl?: string;
  },
) => {
  const job = await prisma.staffJobPost.findFirst({
    where: { id: jobId, status: "OPEN", business: { status: "VERIFIED", businessType: "COMPANY" } },
    include: { business: { select: { id: true, accountId: true, businessName: true } } },
  });
  if (!job) throw new AppError("This job circular is no longer accepting applications", 404);
  if (job.filledCount >= job.openings) throw new AppError("All openings for this position have been filled", 409);

  const email = input.email.trim().toLowerCase();
  const duplicate = await prisma.staffJobApplication.findUnique({
    where: { jobPostId_email: { jobPostId: jobId, email } },
  });
  if (duplicate) throw new AppError("You have already applied for this position with this email", 409);

  const app = await prisma.staffJobApplication.create({
    data: {
      jobPostId: jobId,
      applicantName: input.applicantName.trim(),
      phone: input.phone.trim(),
      email,
      experienceYears: input.experienceYears,
      workAreas: input.workAreas,
      skills: input.skills,
      nidNumber: input.nidNumber?.trim() || null,
      coverNote: input.coverNote.trim(),
      resumeUrl: input.resumeUrl || null,
    },
  });

  await notify({
    userId: job.business.accountId,
    type: "SYSTEM",
    event: "jobs.application_received",
    title: "New staff application",
    body: `${app.applicantName} applied for "${job.title}". Review their profile in Staff Management.`,
    href: "/provider/p_staff",
  });

  return app;
};

/* ---------------------------------- provider --------------------------------- */
const requireVerifiedAgency = async (accountId: string) => {
  const biz = await prisma.businessProfile.findUnique({ where: { accountId } });
  if (!biz) throw new AppError("Register your business profile first", 400);
  if (biz.businessType !== "COMPANY") {
    throw new AppError("Only Agency / Company accounts can post staff job circulars.", 403);
  }
  if (biz.status !== "VERIFIED") {
    throw new AppError("Your agency must be verified before posting public job circulars.", 403);
  }
  return biz;
};

const listProviderJobs = async (accountId: string) => {
  const biz = await prisma.businessProfile.findUnique({ where: { accountId }, select: { id: true } });
  if (!biz) return [];
  const rows = await prisma.staffJobPost.findMany({
    where: { businessId: biz.id },
    include: { _count: { select: { applications: true } } },
    orderBy: { createdAt: "desc" },
  });
  return rows.map(toJobDto);
};

const createProviderJob = async (
  accountId: string,
  input: {
    title: string; role: StaffRole; skills: string[]; description: string; requirements: string;
    workAreas: string[]; payType: StaffPayType; payAmount: number; openings: number;
  },
) => {
  const biz = await requireVerifiedAgency(accountId);
  const created = await prisma.staffJobPost.create({
    data: { ...input, businessId: biz.id },
    include: { _count: { select: { applications: true } } },
  });
  return toJobDto(created);
};

const updateProviderJob = async (accountId: string, jobId: string, input: Record<string, unknown>) => {
  const biz = await requireVerifiedAgency(accountId);
  const existing = await prisma.staffJobPost.findFirst({ where: { id: jobId, businessId: biz.id } });
  if (!existing) throw new AppError("Job circular not found", 404);
  if (existing.status === "MODERATED" && input.status === "OPEN") {
    throw new AppError("This job circular was moderated by an admin and cannot be reopened directly.", 403);
  }
  const updated = await prisma.staffJobPost.update({
    where: { id: jobId },
    data: input as Prisma.StaffJobPostUpdateInput,
    include: { _count: { select: { applications: true } } },
  });
  return toJobDto(updated);
};

const deleteProviderJob = async (accountId: string, jobId: string) => {
  const biz = await requireVerifiedAgency(accountId);
  const existing = await prisma.staffJobPost.findFirst({ where: { id: jobId, businessId: biz.id } });
  if (!existing) throw new AppError("Job circular not found", 404);
  await prisma.staffJobPost.delete({ where: { id: jobId } });
};

const listJobApplications = async (accountId: string, jobId: string) => {
  const biz = await prisma.businessProfile.findUnique({ where: { accountId }, select: { id: true } });
  if (!biz) throw new AppError("Business profile not found", 404);
  const job = await prisma.staffJobPost.findFirst({ where: { id: jobId, businessId: biz.id } });
  if (!job) throw new AppError("Job circular not found", 404);
  return prisma.staffJobApplication.findMany({
    where: { jobPostId: jobId },
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
  });
};

const decideApplication = async (
  accountId: string,
  appId: string,
  input: { status: "SHORTLISTED" | "HIRED" | "REJECTED"; reviewNote?: string },
) => {
  const biz = await requireVerifiedAgency(accountId);
  const app = await prisma.staffJobApplication.findFirst({
    where: { id: appId, jobPost: { businessId: biz.id } },
    include: { jobPost: true },
  });
  if (!app) throw new AppError("Application not found", 404);
  if (app.status === "HIRED") throw new AppError("This applicant has already been hired.", 409);

  if (input.status !== "HIRED") {
    return prisma.staffJobApplication.update({
      where: { id: app.id },
      data: { status: input.status, ...(input.reviewNote !== undefined ? { reviewNote: input.reviewNote } : {}) },
    });
  }

  const job = app.jobPost;
  if (job.status !== "OPEN") throw new AppError("This job circular is not open.", 409);
  if (job.filledCount >= job.openings) throw new AppError("All openings for this job circular are already filled.", 409);

  await assertWithinPlan(accountId, "staff");
  await assertSingleActiveCompany(app.email, biz.id);

  const inviteToken = randomBytes(24).toString("hex");
  const inviteExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60_000);

  const result = await prisma.$transaction(async (tx) => {
    const staff = await tx.staffMember.create({
      data: {
        businessId: biz.id,
        name: app.applicantName,
        role: job.role,
        skills: app.skills.length > 0 ? app.skills : job.skills,
        phone: app.phone,
        email: app.email.toLowerCase(),
        status: "ACTIVE",
        payType: job.payType,
        payAmount: job.payAmount,
        inviteToken,
        inviteExpiresAt,
        invitedAt: new Date(),
      },
    });

    const updatedApp = await tx.staffJobApplication.update({
      where: { id: app.id },
      data: {
        status: "HIRED",
        hiredStaffId: staff.id,
        ...(input.reviewNote !== undefined ? { reviewNote: input.reviewNote } : {}),
      },
    });

    const nextFilled = job.filledCount + 1;
    await tx.staffJobPost.update({
      where: { id: job.id },
      data: {
        filledCount: nextFilled,
        ...(nextFilled >= job.openings ? { status: "CLOSED" } : {}),
      },
    });

    return { application: updatedApp, staff };
  });

  const inviteUrl = inviteUrlFor(inviteToken);
  await enqueueEmail({
    to: app.email,
    subject: `You're hired! Join ${biz.businessName} on ServiceHub`,
    body: `Congratulations ${app.applicantName}!\n\n${biz.businessName} approved your application for "${job.title}".\n\nActivate your Staff Portal account here:\n${inviteUrl}\n\nThis link expires in 7 days.\n\n— ServiceHub`,
  }).catch(() => undefined);

  return {
    application: result.application,
    staff: { ...result.staff, payAmount: Number(result.staff.payAmount) },
    inviteUrl,
  };
};

/* ----------------------------------- admin ----------------------------------- */
const listAdminJobs = async (q: { status?: string; page?: string; limit?: string }) => {
  const page = Math.max(1, Number(q.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(q.limit) || 20));
  const where: Prisma.StaffJobPostWhereInput = q.status ? { status: q.status as Prisma.EnumJobPostStatusFilter } : {};
  const [rows, total] = await Promise.all([
    prisma.staffJobPost.findMany({
      where,
      include: {
        business: { select: { id: true, businessName: true, logoUrl: true, city: true, ratingAvg: true, ratingCount: true } },
        _count: { select: { applications: true } },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.staffJobPost.count({ where }),
  ]);
  return { items: rows.map(toJobDto), meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
};

const moderateJob = async (jobId: string, input: { status: "OPEN" | "MODERATED"; moderationNote?: string }) => {
  const existing = await prisma.staffJobPost.findUnique({ where: { id: jobId } });
  if (!existing) throw new AppError("Job circular not found", 404);
  const updated = await prisma.staffJobPost.update({
    where: { id: jobId },
    data: { status: input.status, moderationNote: input.moderationNote ?? null },
  });
  return updated;
};

export const jobsService = {
  listPublicJobs,
  getPublicJob,
  applyToJob,
  listProviderJobs,
  createProviderJob,
  updateProviderJob,
  deleteProviderJob,
  listJobApplications,
  decideApplication,
  listAdminJobs,
  moderateJob,
};
