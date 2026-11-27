import { z } from "zod";
import { toPlainText } from "./review.shared.js";

const uuid = z.string().uuid("Invalid id");
const idParam = z.object({ params: z.object({ id: uuid }) });
const pageParams = { page: z.string().optional(), limit: z.string().optional() };
const rating = z.number().int("Rating must be a whole number from 1 to 5").min(1, "Rating must be from 1 to 5").max(5, "Rating must be from 1 to 5");
const ratingQuery = z.string().regex(/^[1-5]$/, "rating must be 1–5").transform(Number);
const flag = z.enum(["true", "false"]).transform((v) => v === "true");
const search = z.string().trim().max(100).optional();
/** free text typed by a user: tags stripped, length checked before AND after so nothing sneaks past the limit */
const plain = (max: number) => z.string().trim().max(max, `At most ${max} characters`).transform(toPlainText);
const required = (min: number, max: number, what: string) => plain(max).refine((v) => v.length >= min, `Please write a ${what} (at least ${min} characters)`);

/* ------------------------------------------------- public ------------------------------------------------- */
export const PUBLIC_SORTS = ["newest", "highest", "lowest"] as const;
export const publicReviewQuery = z.object({ ...pageParams, rating: ratingQuery.optional(), sort: z.enum(PUBLIC_SORTS).default("newest") }).strict();
export type PublicReviewQuery = z.infer<typeof publicReviewQuery>;

/* ------------------------------------------------ customer ------------------------------------------------ */
const create = z.object({ params: idParam.shape.params, body: z.object({ rating, text: plain(2000).default("") }).strict() });
const update = z.object({
  params: idParam.shape.params,
  body: z.object({ rating: rating.optional(), text: plain(2000).optional() }).strict().refine((b) => b.rating !== undefined || b.text !== undefined, "Send a rating and/or a text to change"),
});
export const myReviewQuery = z.object(pageParams).strict();

/* ------------------------------------------------ provider ------------------------------------------------ */
export const PROVIDER_STATUSES = ["VISIBLE", "HIDDEN"] as const;
export const providerReviewQuery = z.object({
  ...pageParams, search, status: z.enum(PROVIDER_STATUSES).optional(), rating: ratingQuery.optional(), replied: flag.optional(), serviceId: uuid.optional(),
}).strict();
export type ProviderReviewQuery = z.infer<typeof providerReviewQuery>;
const reply = z.object({ params: idParam.shape.params, body: z.object({ text: required(2, 1000, "reply") }).strict() });
const report = z.object({ params: idParam.shape.params, body: z.object({ reason: required(3, 500, "reason") }).strict() });

/* ------------------------------------------------- admin -------------------------------------------------- */
export const ADMIN_SORTS = ["newest", "oldest", "highest", "lowest"] as const;
export const ADMIN_STATUSES = ["VISIBLE", "HIDDEN", "FLAGGED"] as const;
export const adminReviewQuery = z.object({
  ...pageParams, search, status: z.enum(ADMIN_STATUSES).optional(), rating: ratingQuery.optional(), flagged: flag.optional(), reported: flag.optional(),
  serviceId: uuid.optional(), providerId: uuid.optional(), sort: z.enum(ADMIN_SORTS).default("newest"),
}).strict();
export type AdminReviewQuery = z.infer<typeof adminReviewQuery>;
const hide = z.object({ params: idParam.shape.params, body: z.object({ reason: required(3, 500, "reason") }).strict() });
const dismiss = z.object({ params: idParam.shape.params, body: z.object({ note: plain(500).default("") }).strict().default({ note: "" }) });

export const reviewsValidation = { idParam, create, update, reply, report, hide, dismiss };
