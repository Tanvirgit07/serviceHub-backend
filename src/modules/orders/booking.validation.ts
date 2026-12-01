import { z } from "zod";
import { daysBetween, isValidDate } from "../../utils/timezone.js";
import { WEEK_DAYS } from "../business/business.validation.js";
import { ORDER_SORTS, ORDER_STATUSES } from "./order.list.js";
import { MAX_CALENDAR_DAYS } from "./order.availability.service.js";
import { plainText } from "./order.shared.js";

const uuid = z.string().uuid("Invalid id");
export const idParam = z.object({ params: z.object({ id: uuid }) });
const date = z.string().refine(isValidDate, "Use a valid date as YYYY-MM-DD");
const instant = z.string().datetime({ offset: true, message: "Use an ISO date-time, e.g. 2026-12-01T04:00:00.000Z" }).transform((v) => new Date(v));

/** Free text is stored as plain text (tags are stripped). */
const text = (max: number) => z.string().trim().max(max).transform(plainText);
const requiredText = (max: number, what: string) => text(max).refine((v) => v.length >= 3, `Please write a ${what} (at least 3 characters)`);

/* --------------------------------- slots & booking --------------------------------- */
export const slotsQuery = z.object({ date }).strict();

const createBody = z.object({
  serviceId: uuid,
  scheduledAt: instant,
  addressId: uuid,
  notes: text(1000).default(""),
  paymentMethod: z.enum(["CARD", "BKASH", "NAGAD", "CASH"]).optional(),
  /** the customer saw the "you already have this booked" warning and wants another one anyway */
  confirmDuplicate: z.boolean().optional(),
}).strict();
const createOrder = z.object({ body: createBody });
export type CreateOrderDto = z.infer<typeof createBody>;

const complete = z.object({ params: idParam.shape.params, body: z.object({ code: z.string().trim().regex(/^\d{4}$/, "The completion code has 4 digits").optional() }).strict().default({}) });
const cancelOptional = z.object({ params: idParam.shape.params, body: z.object({ reason: text(500).default("") }).strict().default({ reason: "" }) });
const cancelRequired = z.object({ params: idParam.shape.params, body: z.object({ reason: requiredText(500, "reason") }).strict() });
const reschedule = z.object({ params: idParam.shape.params, body: z.object({ scheduledAt: instant, note: text(500).default("") }).strict() });

/* ---------------------------------- provider actions ---------------------------------- */
const acceptOrder = z.object({
  params: idParam.shape.params,
  body: z.object({
    staffId: uuid.nullish(),
    staffIds: z.array(uuid).max(10).optional(),
  }).strict().default({}),
});
const assignStaff = z.object({
  params: idParam.shape.params,
  body: z.object({
    staffId: uuid.nullable().optional(),
    staffIds: z.array(uuid).max(10).optional(),
  }).strict(),
});
const rescheduleDecision = z.object({ params: idParam.shape.params, body: z.object({ note: text(500).default("") }).strict().default({ note: "" }) });

const day = z.object({ open: z.boolean(), from: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM"), to: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM") })
  .strict().refine((d) => !d.open || d.from < d.to, "Closing time must be after opening time");
const blockedDate = z.object({ date, reason: text(200).default("") }).strict();
const saveAvailability = z.object({
  body: z.object({
    override: z.object(Object.fromEntries(WEEK_DAYS.map((d) => [d, day.optional()])) as Record<(typeof WEEK_DAYS)[number], z.ZodOptional<typeof day>>).strict().optional(),
    blockedDates: z.array(blockedDate).max(366).optional(),
  }).strict().refine((b) => b.override !== undefined || b.blockedDates !== undefined, "Send override and/or blockedDates"),
});
const addBlockedDate = z.object({ body: blockedDate });

/* ------------------------------------ list queries ------------------------------------ */
const status = z.string().transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean))
  .pipe(z.array(z.enum(ORDER_STATUSES)).min(1).max(ORDER_STATUSES.length));
const baseList = {
  page: z.string().optional(), limit: z.string().optional(),
  search: z.string().trim().max(100).optional(),
  status: status.optional(),
  sort: z.enum(ORDER_SORTS).default("newest"),
  from: date.optional(), to: date.optional(),
};
const range = (q: { from?: string; to?: string }) => !q.from || !q.to || q.from <= q.to;
const rangeMsg = { message: "from must not be after to", path: ["to"] };
const payment = z.enum(["UNPAID", "PENDING", "PAID", "FAILED", "REFUNDED"]);

export const customerOrderQuery = z.object(baseList).strict().refine(range, rangeMsg);
export const providerOrderQuery = z.object({ ...baseList, paymentStatus: payment.optional(), customerId: uuid.optional() }).strict().refine(range, rangeMsg);
export const adminOrderQuery = z.object({ ...baseList, paymentStatus: payment.optional(), providerId: uuid.optional(), customerId: uuid.optional(), serviceId: uuid.optional() }).strict().refine(range, rangeMsg);

const calendarBase = { from: date, to: date };
const calendarRange = (q: { from: string; to: string }) => q.from <= q.to && daysBetween(q.from, q.to) < MAX_CALENDAR_DAYS;
const calendarMsg = { message: `Use a range of 1 to ${MAX_CALENDAR_DAYS} days (from ≤ to)`, path: ["to"] };
export const providerCalendarQuery = z.object(calendarBase).strict().refine(calendarRange, calendarMsg);
export const adminCalendarQuery = z.object({ ...calendarBase, providerId: uuid.optional(), status: z.enum(["PENDING", "CONFIRMED", "IN_PROGRESS", "COMPLETED", "NO_SHOW"]).optional() }).strict().refine(calendarRange, calendarMsg);

const note = z.object({ params: idParam.shape.params, body: z.object({ note: requiredText(1000, "note") }).strict() });

export const bookingValidation = { idParam, createOrder, acceptOrder, complete, cancelOptional, cancelRequired, reschedule, assignStaff, rescheduleDecision, saveAvailability, addBlockedDate, note };
