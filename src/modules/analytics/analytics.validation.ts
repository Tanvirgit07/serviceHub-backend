import { z } from "zod";
import { RANGES } from "./period.js";
import { REPORT_TYPES } from "./admin.reports.service.js";
import { SEGMENTS } from "./crm.service.js";

const uuid = z.string().uuid("Invalid id");
const idParam = z.object({ params: z.object({ id: uuid }) });
const customerParam = z.object({ params: z.object({ customerId: uuid }) });
const pageParams = { page: z.string().optional(), limit: z.string().optional() };

export const rangeQuery = z.object({ range: z.enum(RANGES).default("30d") }).strict();
export const reportQuery = z.object({ range: z.enum(RANGES).default("30d"), format: z.enum(["json", "csv"]).default("json") }).strict();
export const reportParam = z.object({ params: z.object({ type: z.enum(REPORT_TYPES) }) });

export const customerQuery = z.object({
  ...pageParams, search: z.string().trim().max(100).optional(), segment: z.enum(SEGMENTS).optional(), tag: z.string().trim().toLowerCase().max(30).optional(),
  sort: z.enum(["recent", "oldest", "value", "orders", "name"]).default("recent"),
}).strict();
export const followUpListQuery = z.object({ ...pageParams, status: z.enum(["OPEN", "DONE"]).optional() }).strict();

const noteBody = z.object({ params: customerParam.shape.params, body: z.object({ text: z.string().trim().min(2, "Write the note first").max(2000, "At most 2000 characters") }).strict() });
const followUpBody = z.object({
  params: customerParam.shape.params,
  body: z.object({ dueAt: z.string().datetime({ message: "dueAt must be an ISO date-time" }).transform((v) => new Date(v)), note: z.string().trim().min(2, "Say what it is about").max(500) }).strict(),
});
const followUpPatch = z.object({
  params: idParam.shape.params,
  body: z.object({ done: z.boolean().optional(), dueAt: z.string().datetime().transform((v) => new Date(v)).optional(), note: z.string().trim().min(2).max(500).optional() }).strict()
    .refine((b) => b.done !== undefined || b.dueAt !== undefined || b.note !== undefined, "Nothing to update"),
});
const tags = z.object({ params: customerParam.shape.params, body: z.object({ tags: z.array(z.string().trim().min(2).max(30)).max(12) }).strict() });

export const analyticsValidation = { idParam, customerParam, noteBody, followUpBody, followUpPatch, tags };
