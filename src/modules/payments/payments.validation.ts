import { z } from "zod";
import { isValidDate } from "../../utils/timezone.js";
import { sanitizeHtml, stripHtml } from "../../utils/sanitizeHtml.js";
import { PAYMENT_SORTS, PAYMENT_STATUSES } from "./payment.list.js";
import { REFUND_SORTS, REFUND_STATUSES } from "./refund.service.js";
import { PAYOUT_SORTS, PAYOUT_STATUSES } from "./payout.service.js";

const uuid = z.string().uuid("Invalid id");
const idParam = z.object({ params: z.object({ id: uuid }) });
const date = z.string().refine(isValidDate, "Use a valid date as YYYY-MM-DD");
const METHODS = ["CARD", "BKASH", "NAGAD", "CASH"] as const;
const money = z.number().positive("Enter an amount greater than zero").max(10_000_000).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "Use at most 2 decimal places");
const plain = (max: number) => z.string().trim().max(max).transform((v) => stripHtml(v).trim());
const required = (min: number, max: number, what: string) => plain(max).refine((v) => v.length >= min, `Please write a ${what} (at least ${min} characters)`);
const csv = <T extends string>(values: readonly [T, ...T[]]) => z.string().transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean)).pipe(z.array(z.enum(values)).min(1).max(values.length));
const pageParams = { page: z.string().optional(), limit: z.string().optional() };
const rangeParams = { from: date.optional(), to: date.optional() };
const orderedRange = (q: { from?: string; to?: string }) => !q.from || !q.to || q.from <= q.to;
const rangeMsg = { message: "from must not be after to", path: ["to"] };

/* ----------------------------------------------- customer ----------------------------------------------- */
const checkout = z.object({ body: z.object({ orderId: uuid, method: z.enum(METHODS), /** which enabled gateway to use for an online method (default: the first one) */ gateway: z.enum(["stripe", "sslcommerz", "sandbox"]).optional() }).strict() });
const sandboxComplete = z.object({ body: z.object({ paymentId: uuid, cardNumber: z.string().trim().regex(/^[\d\s-]{0,32}$/, "Card number may only contain digits").optional() }).strict() });
const refundRequest = z.object({
  params: idParam.shape.params,
  // rich text from the editor: sanitized on write, then it must still say something
  body: z.object({ reason: z.string().max(5000).transform((v) => sanitizeHtml(v)).refine((v) => stripHtml(v).trim().length >= 3 && stripHtml(v).length <= 1500, "Please explain why you want a refund (3–1500 characters)"), amount: money.optional() }).strict(),
});

const paymentQueryBase = { ...pageParams, search: z.string().trim().max(100).optional(), status: csv(PAYMENT_STATUSES).optional(), method: csv(METHODS).optional(), sort: z.enum(PAYMENT_SORTS).default("newest"), ...rangeParams };
export const customerPaymentQuery = z.object(paymentQueryBase).strict().refine(orderedRange, rangeMsg);
export const adminPaymentQuery = z.object({ ...paymentQueryBase, providerId: uuid.optional(), customerId: uuid.optional(), orderId: uuid.optional() }).strict().refine(orderedRange, rangeMsg);
export const receiptQuery = z.object({ format: z.enum(["html", "json"]).default("html") }).strict();
export const pageQuery = z.object(pageParams).strict();

/* ------------------------------------------------ admin ------------------------------------------------ */
const note = (required_: boolean) => z.object({ params: idParam.shape.params, body: z.object({ note: required_ ? required(3, 1000, "note") : plain(1000).default("") }).strict().default({ note: "" }) });
const approveRefund = z.object({ params: idParam.shape.params, body: z.object({ note: plain(1000).default(""), amount: money.optional() }).strict().default({ note: "" }) });
const rejectRefund = z.object({ params: idParam.shape.params, body: z.object({ note: required(3, 1000, "reason") }).strict() });
const payoutDecision = note(false);
const rejectPayout = rejectRefund;
const markPaid = z.object({ params: idParam.shape.params, body: z.object({ reference: required(3, 80, "payment reference") }).strict() });

export const adminRefundQuery = z.object({ ...pageParams, search: z.string().trim().max(100).optional(), status: csv(REFUND_STATUSES).optional(), sort: z.enum(REFUND_SORTS).default("newest"), ...rangeParams, providerId: uuid.optional(), customerId: uuid.optional() }).strict().refine(orderedRange, rangeMsg);
export const adminPayoutQuery = z.object({ ...pageParams, search: z.string().trim().max(100).optional(), status: csv(PAYOUT_STATUSES).optional(), sort: z.enum(PAYOUT_SORTS).default("newest"), ...rangeParams, providerId: uuid.optional() }).strict().refine(orderedRange, rangeMsg);
export const providerPayoutQuery = z.object({ ...pageParams, search: z.string().trim().max(100).optional(), status: csv(PAYOUT_STATUSES).optional(), sort: z.enum(PAYOUT_SORTS).default("newest"), ...rangeParams }).strict().refine(orderedRange, rangeMsg);

const rate = z.number().min(0).max(50).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "Use at most 2 decimal places");
const instant = z.string().datetime({ offset: true }).transform((v) => new Date(v));
const ruleFields = { rate, reason: plain(200).default(""), startsAt: instant.nullable().optional(), endsAt: instant.nullable().optional(), active: z.boolean().default(true) };
const window = (r: { startsAt?: Date | null; endsAt?: Date | null }) => !r.startsAt || !r.endsAt || r.startsAt < r.endsAt;
const createRule = z.object({
  body: z.object({ providerId: uuid.nullable().optional(), categoryId: uuid.nullable().optional(), ...ruleFields }).strict()
    .refine((r) => !!r.providerId || !!r.categoryId, { message: "Choose a provider and/or a category", path: ["providerId"] })
    .refine(window, { message: "endsAt must be after startsAt", path: ["endsAt"] }),
});
const updateRule = z.object({
  params: idParam.shape.params,
  body: z.object({ rate: rate.optional(), reason: plain(200).optional(), startsAt: instant.nullable().optional(), endsAt: instant.nullable().optional(), active: z.boolean().optional() }).strict()
    .refine((b) => Object.keys(b).length > 0, "Send at least one field to change").refine(window, { message: "endsAt must be after startsAt", path: ["endsAt"] }),
});
export const ruleQuery = z.object({ ...pageParams, providerId: uuid.optional(), categoryId: uuid.optional(), active: z.enum(["true", "false"]).transform((v) => v === "true").optional(), search: z.string().trim().max(100).optional() }).strict();
export const reportQuery = z.object({ ...rangeParams }).strict().refine(orderedRange, rangeMsg);

const KINDS = ["PAYMENT", "EARNING_RELEASE", "CASH_SETTLEMENT", "REFUND", "PAYOUT"] as const;
export const ledgerQuery = z.object({
  ...pageParams, account: z.enum(["GATEWAY_CLEARING", "PLATFORM_REVENUE", "TAX_PAYABLE", "PROVIDER_PENDING", "PROVIDER_PAYABLE", "PAYOUTS"]).optional(), kind: z.enum(KINDS).optional(),
  direction: z.enum(["DEBIT", "CREDIT"]).optional(), transactionId: uuid.optional(), orderId: uuid.optional(), paymentId: uuid.optional(), providerId: uuid.optional(), ...rangeParams, sort: z.enum(["newest", "oldest"]).default("newest"),
}).strict().refine(orderedRange, rangeMsg);

/* ----------------------------------------------- provider ----------------------------------------------- */
const methodFields = {
  label: plain(60).refine((v) => v.length >= 2, "Give the method a name (at least 2 characters)"),
  accountName: plain(80).refine((v) => v.length >= 2, "Enter the account holder's name"),
  accountNumber: z.string().trim().min(4, "Enter the account or mobile number").max(40),
  bankName: plain(80).optional(), branch: plain(80).optional(), isDefault: z.boolean().optional(),
};
const createMethod = z.object({ body: z.object({ type: z.enum(["BANK", "BKASH", "NAGAD"]), ...methodFields }).strict() });
const updateMethod = z.object({
  params: idParam.shape.params,
  body: z.object({ label: methodFields.label.optional(), accountName: methodFields.accountName.optional(), accountNumber: methodFields.accountNumber.optional(), bankName: methodFields.bankName, branch: methodFields.branch, isDefault: z.boolean().optional() }).strict()
    .refine((b) => Object.keys(b).length > 0, "Send at least one field to change"),
});
const requestPayout = z.object({ body: z.object({ amount: money, methodId: uuid }).strict() });
const payDue = z.object({ body: z.object({ amount: money.optional(), gateway: z.enum(["stripe", "sandbox"]).optional() }).strict() });
const confirmPayDue = z.object({ body: z.object({ sessionId: z.string().trim().min(5).max(200) }).strict() });
export const transactionQuery = z.object({
  ...pageParams, kind: csv(KINDS).optional(), bucket: z.enum(["pending", "available"]).optional(), direction: z.enum(["CREDIT", "DEBIT"]).optional(),
  search: z.string().trim().max(100).optional(), ...rangeParams, sort: z.enum(["newest", "oldest"]).default("newest"),
}).strict().refine(orderedRange, rangeMsg);

export const paymentsValidation = { idParam, checkout, sandboxComplete, refundRequest, approveRefund, rejectRefund, payoutDecision, rejectPayout, markPaid, createRule, updateRule, createMethod, updateMethod, requestPayout, payDue, confirmPayDue };
