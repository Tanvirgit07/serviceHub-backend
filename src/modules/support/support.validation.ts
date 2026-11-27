import { z } from "zod";
import { CLOUDINARY_PREFIX, DISPUTE_REASONS, DISPUTE_STATUSES, PRIORITIES, TICKET_STATUSES } from "./support.shared.js";

const uuid = z.string().uuid("Invalid id");
/** a ticket / dispute is addressed by uuid or by its number (TCK-4400 / DSP-2200) */
const ref = z.string().trim().min(3).max(40).regex(/^[A-Za-z0-9-]+$/, "Invalid id");
const refParam = z.object({ params: z.object({ id: ref }) });
const idParam = z.object({ params: z.object({ id: uuid }) });
const pageParams = { page: z.string().optional(), limit: z.string().optional() };
const flag = z.enum(["true", "false"]).transform((v) => v === "true");
const csv = <T extends string>(values: readonly [T, ...T[]]) => z.string().transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean)).pipe(z.array(z.enum(values)).max(values.length));
const search = z.string().trim().max(100).optional();
const html = (min: number, max: number, what: string) => z.string().trim().min(min, `${what} is required`).max(max, `${what} is too long`);

const attachment = z.object({ url: z.string().url().max(500).startsWith(CLOUDINARY_PREFIX, "Attachments must be uploaded through ServiceHub"), name: z.string().trim().min(1).max(150) }).strict();
const attachments = z.array(attachment).max(5).optional();

/* ------------------------------------------------- tickets ------------------------------------------------- */
const createTicket = z.object({
  body: z.object({ category: z.string().trim().min(2).max(60), subject: z.string().trim().min(5, "Subject is at least 5 characters").max(150), message: html(1, 20_000, "Message"), orderId: uuid.optional(), attachments }).strict(),
});
const ticketMessage = z.object({ params: refParam.shape.params, body: z.object({ body: html(1, 20_000, "Message"), attachments }).strict() });
const closeTicket = z.object({ params: refParam.shape.params, body: z.object({ csat: z.number().int().min(1).max(5).optional() }).strict().default({}) });
export const myTicketQuery = z.object({ ...pageParams, status: z.enum(TICKET_STATUSES).optional(), search }).strict();

export const adminTicketQuery = z.object({
  ...pageParams, status: csv(TICKET_STATUSES).optional(), priority: csv(PRIORITIES).optional(), category: z.string().trim().max(60).optional(), requesterRole: z.enum(["CUSTOMER", "PROVIDER"]).optional(),
  assignee: z.union([z.literal("me"), z.literal("unassigned"), uuid]).optional(), search, overdue: flag.optional(), sort: z.enum(["newest", "oldest", "priority", "sla"]).default("newest"),
}).strict();
const assign = z.object({ params: refParam.shape.params, body: z.object({ assigneeId: uuid.nullable() }).strict() });
const status = z.object({ params: refParam.shape.params, body: z.object({ status: z.enum(TICKET_STATUSES) }).strict() });
const priority = z.object({ params: refParam.shape.params, body: z.object({ priority: z.enum(PRIORITIES) }).strict() });
const staffReply = z.object({ params: refParam.shape.params, body: z.object({ body: html(1, 20_000, "Reply"), internal: z.boolean().optional(), status: z.enum(["IN_REVIEW", "RESOLVED"]).optional(), attachments }).strict() });

const canned = z.object({ body: z.object({ label: z.string().trim().min(2).max(60), body: html(3, 5000, "Reply text") }).strict() });
const cannedUpdate = z.object({
  params: idParam.shape.params,
  body: z.object({ label: z.string().trim().min(2).max(60).optional(), body: html(3, 5000, "Reply text").optional() }).strict().refine((b) => b.label !== undefined || b.body !== undefined, "Nothing to update"),
});

/* ------------------------------------------------ disputes ------------------------------------------------ */
const openDispute = z.object({ params: idParam.shape.params, body: z.object({ reason: z.enum(DISPUTE_REASONS), description: html(15, 10_000, "Description") }).strict() });
const disputeMessage = z.object({ params: refParam.shape.params, body: z.object({ body: html(1, 10_000, "Message") }).strict() });
export const myDisputeQuery = z.object({ ...pageParams, status: z.enum(DISPUTE_STATUSES).optional() }).strict();
export const adminDisputeQuery = z.object({
  ...pageParams, status: csv(DISPUTE_STATUSES).optional(), priority: csv(PRIORITIES).optional(), reason: z.enum(DISPUTE_REASONS).optional(),
  assignee: z.union([z.literal("me"), z.literal("unassigned"), uuid]).optional(), search, overdue: flag.optional(), sort: z.enum(["newest", "oldest", "sla", "amount"]).default("newest"),
}).strict();
const adminDisputeMessage = z.object({ params: refParam.shape.params, body: z.object({ body: html(1, 10_000, "Message"), to: z.enum(["CUSTOMER", "PROVIDER"]).optional(), internal: z.boolean().optional() }).strict() });
const escalate = z.object({ params: refParam.shape.params, body: z.object({ note: html(3, 1000, "Note") }).strict() });
const resolve = z.object({
  params: refParam.shape.params,
  body: z.object({ resolution: z.enum(["REFUND", "PARTIAL_REFUND", "DISMISS"]), amount: z.number().positive().max(10_000_000).optional(), note: html(3, 10_000, "Decision note") }).strict()
    .refine((b) => b.resolution !== "PARTIAL_REFUND" || b.amount !== undefined, { message: "Enter the refund amount for a partial refund", path: ["amount"] })
    .refine((b) => b.resolution !== "DISMISS" || b.amount === undefined, { message: "A dismissed dispute has no refund amount", path: ["amount"] }),
});

export const supportValidation = {
  idParam, refParam, createTicket, ticketMessage, closeTicket, assign, status, priority, staffReply, canned, cannedUpdate,
  openDispute, disputeMessage, adminDisputeMessage, escalate, resolve,
};
