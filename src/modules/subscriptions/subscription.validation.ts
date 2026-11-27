import { z } from "zod";
import { INTERVALS } from "./plan.shared.js";

const uuid = z.string().uuid("Invalid id");
const idParam = z.object({ params: z.object({ id: uuid }) });
const refParam = z.object({ params: z.object({ id: z.string().trim().min(3).max(40).regex(/^[A-Za-z0-9-]+$/, "Invalid id") }) });
const pageParams = { page: z.string().optional(), limit: z.string().optional() };
const money = (max = 1_000_000) => z.number().min(0).max(max);
const int = (min: number, max: number) => z.number().int().min(min).max(max);

const planFields = {
  name: z.string().trim().min(2, "Plan name is required").max(40), description: z.string().max(5000).optional(),
  monthlyPrice: money(), yearlyPrice: money(), commissionDiscount: z.number().min(0).max(20), maxServices: int(1, 100_000), maxStaff: int(1, 100_000),
  features: z.array(z.string().trim().max(120)).max(20), trialDays: int(0, 90), isActive: z.boolean(), isPopular: z.boolean(),
  isDefault: z.boolean().optional(), sortOrder: int(0, 1000).optional(),
};
/** creating a plan fills in sensible defaults; PATCH must NOT (an omitted field means "leave it alone") */
const planBody = z.object({ ...planFields, features: planFields.features.default([]), trialDays: planFields.trialDays.default(0), isActive: planFields.isActive.default(true), isPopular: planFields.isPopular.default(false) }).strict();
const planPatch = z.object(planFields).partial().strict();
const createPlan = z.object({ body: planBody });
const updatePlan = z.object({
  params: idParam.shape.params,
  body: planPatch.refine((b) => Object.keys(b).length > 0, "Nothing to update"),
});

const subscribe = z.object({ body: z.object({ planId: uuid, interval: z.enum(INTERVALS).default("MONTHLY") }).strict() });
const cancel = z.object({ body: z.object({ reason: z.string().trim().max(300).optional() }).strict().default({}) });
export const myInvoiceQuery = z.object(pageParams).strict();

export const subscriptionQuery = z.object({
  ...pageParams, status: z.enum(["TRIALING", "ACTIVE", "EXPIRED", "CANCELLED"]).optional(), planId: uuid.optional(), search: z.string().trim().max(100).optional(),
  sort: z.enum(["newest", "oldest", "renews", "mrr"]).default("newest"),
}).strict();
const change = z.object({ params: refParam.shape.params, body: z.object({ planId: uuid, interval: z.enum(INTERVALS).optional(), reason: z.string().trim().min(3, "Give a reason").max(300) }).strict() });
const adminCancel = z.object({ params: refParam.shape.params, body: z.object({ reason: z.string().trim().min(3, "Give a reason").max(300), immediately: z.boolean().optional() }).strict() });
const reactivate = z.object({ params: refParam.shape.params, body: z.object({ reason: z.string().trim().min(3, "Give a reason").max(300) }).strict() });
export const invoiceQuery = z.object({ ...pageParams, status: z.enum(["PAID", "PENDING", "FAILED", "VOID"]).optional(), search: z.string().trim().max(100).optional() }).strict();
const markPaid = z.object({ params: idParam.shape.params, body: z.object({ reference: z.string().trim().min(3, "Enter the payment reference").max(80) }).strict() });
const voidInv = z.object({ params: idParam.shape.params, body: z.object({ reason: z.string().trim().min(3, "Give a reason").max(300) }).strict() });

export const subscriptionValidation = { idParam, createPlan, updatePlan, subscribe, cancel, change, adminCancel, reactivate, markPaid, voidInv };
