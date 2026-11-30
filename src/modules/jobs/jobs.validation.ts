import { z } from "zod";
import { STAFF_PAY_TYPES, STAFF_ROLE_VALUES } from "../business/business.validation.js";

const idParam = z.object({ params: z.object({ id: z.string().uuid("Invalid id") }) });

const createJobSchema = z.object({
  body: z.object({
    title: z.string().trim().min(3).max(120),
    role: z.enum(STAFF_ROLE_VALUES),
    skills: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
    description: z.string().trim().min(10).max(4000),
    requirements: z.string().trim().max(2000).default(""),
    workAreas: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
    payType: z.enum(STAFF_PAY_TYPES),
    payAmount: z.number().min(0).max(1000000),
    openings: z.number().int().min(1).max(100).default(1),
  }).strict().refine((b) => b.payType !== "PERCENTAGE" || b.payAmount <= 100, {
    message: "Percentage pay cannot exceed 100%",
    path: ["payAmount"],
  }),
});

const updateJobSchema = z.object({
  params: idParam.shape.params,
  body: z.object({
    title: z.string().trim().min(3).max(120).optional(),
    role: z.enum(STAFF_ROLE_VALUES).optional(),
    skills: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
    description: z.string().trim().min(10).max(4000).optional(),
    requirements: z.string().trim().max(2000).optional(),
    workAreas: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
    payType: z.enum(STAFF_PAY_TYPES).optional(),
    payAmount: z.number().min(0).max(1000000).optional(),
    openings: z.number().int().min(1).max(100).optional(),
    status: z.enum(["OPEN", "PAUSED", "CLOSED"]).optional(),
  }).strict().refine((b) => Object.keys(b).length > 0, "Send at least one field"),
});

const applyJobSchema = z.object({
  params: idParam.shape.params,
  body: z.object({
    applicantName: z.string().trim().min(2).max(80),
    phone: z.string().trim().min(6).max(30),
    email: z.string().trim().email().max(120),
    experienceYears: z.number().int().min(0).max(60).default(0),
    workAreas: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
    skills: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
    nidNumber: z.string().trim().min(5).max(40).optional(),
    coverNote: z.string().trim().max(2000).default(""),
    resumeUrl: z.string().trim().url().max(500).optional(),
  }).strict(),
});

const decideApplicationSchema = z.object({
  params: z.object({ appId: z.string().uuid("Invalid application id") }),
  body: z.object({
    status: z.enum(["SHORTLISTED", "HIRED", "REJECTED"]),
    reviewNote: z.string().trim().max(1000).optional(),
  }).strict(),
});

const moderateJobSchema = z.object({
  params: idParam.shape.params,
  body: z.object({
    status: z.enum(["OPEN", "MODERATED"]),
    moderationNote: z.string().trim().max(1000).optional(),
  }).strict(),
});

export const jobsValidation = {
  idParam,
  createJobSchema,
  updateJobSchema,
  applyJobSchema,
  decideApplicationSchema,
  moderateJobSchema,
};
