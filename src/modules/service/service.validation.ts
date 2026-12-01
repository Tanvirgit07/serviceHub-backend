import { z } from "zod";
import { sanitizeHtml, stripHtml } from "../../utils/sanitizeHtml.js";

const uuid = z.string().uuid("Invalid id");
export const idParam = z.object({ params: z.object({ id: uuid }) });
const html = (max: number) => z.string().max(max).transform((v) => sanitizeHtml(v));
const bool = z.enum(["true", "false"], { error: "Use true or false" }).transform((v) => v === "true");
const money = z.coerce.number({ error: "Must be a valid number" });

export const MAX_IMAGES = 8;

/* --------------------------------- provider --------------------------------- */
const highlight = z.object({
  type: z.enum(["INCLUDED", "EXCLUDED", "FEATURE"]),
  text: z.string().trim().min(1, "Highlight text is required").max(200),
}).strict();

const description = html(20000).refine((v) => stripHtml(v).length >= 10, "Description must be at least 10 characters");
const title = z.string({ error: "Title is required" }).trim().min(3, "Title must be at least 3 characters").max(120);
const price = z.coerce.number({ error: "Price must be a valid number" }).positive("Price must be greater than 0").max(10_000_000, "Price is too high");
const staffCommissionPercent = z.coerce.number().min(0, "Commission must be 0 or more").max(100, "Commission cannot exceed 100%");
const duration = z.number().int("Duration is in whole minutes").min(5, "Duration must be at least 5 minutes").max(1440, "Duration cannot exceed 24 hours");

const createBody = z.object({
  title,
  description,
  price,
  staffCommissionPercent: staffCommissionPercent.optional(),
  availability: z.boolean().optional(),
  categoryId: z.string({ error: "Choose a category" }).uuid("Invalid category"),
  /** required: every service belongs to a category AND one of its sub-categories (only admins create sub-categories) */
  subCategoryId: z.string({ error: "Choose a sub-category" }).uuid("Invalid sub-category"),
  duration: duration.nullish(),
  highlights: z.array(highlight).max(20).optional(),
  /** save without sending it for review (verified providers; unverified ones are always drafts) */
  draft: z.boolean().optional(),
}).strict();
const createService = z.object({ body: createBody });

const updateBody = z.object({
  title: title.optional(),
  description: description.optional(),
  price: price.optional(),
  staffCommissionPercent: staffCommissionPercent.optional(),
  availability: z.boolean().optional(),
  categoryId: uuid.optional(),
  subCategoryId: uuid.optional(),
  duration: duration.nullish(),
  highlights: z.array(highlight).max(20).optional(),
}).strict().refine((b) => Object.keys(b).length > 0, "Send at least one field");
const updateService = z.object({ params: idParam.shape.params, body: updateBody });

const availability = z.object({ params: idParam.shape.params, body: z.object({ availability: z.boolean({ error: "availability must be true or false" }) }).strict() });
const imageParams = z.object({ params: z.object({ id: uuid, imageId: uuid }) });
const reorderImages = z.object({ params: idParam.shape.params, body: z.object({ imageIds: z.array(uuid).min(1).max(MAX_IMAGES) }).strict() });

export const providerServiceQuery = z.object({
  page: z.string().optional(), limit: z.string().optional(),
  search: z.string().trim().max(100).optional(),
  status: z.enum(["DRAFT", "PENDING_APPROVAL", "PUBLISHED", "SUSPENDED"]).optional(),
  categoryId: uuid.optional(),
  sortBy: z.enum(["createAt", "title", "price", "status"]).default("createAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
}).strict();
export type ProviderServiceQuery = z.infer<typeof providerServiceQuery>;

/* ---------------------------------- public ---------------------------------- */
export const publicServiceQuery = z.object({
  page: z.string().optional(), limit: z.string().optional(),
  search: z.string().trim().max(100).optional(),
  categoryId: uuid.optional(),
  /** category slug (the website links to /services?category=ac-repair) */
  category: z.string().trim().max(80).optional(),
  subCategoryId: uuid.optional(),
  /** one or more areas/cities, comma separated; matches the business city or service areas */
  area: z.string().trim().max(200).optional(),
  /** business (or owner account) id */
  providerId: uuid.optional(),
  minPrice: money.min(0).optional(),
  maxPrice: money.min(0).optional(),
  rating: money.min(0).max(5).optional(),
  duration: z.enum(["quick", "standard", "long"]).optional(),
  available: bool.optional(),
  verified: bool.default(true),
  sort: z.enum(["popular", "price_asc", "price_desc", "newest", "rating"]).default("popular"),
}).strict().refine((q) => q.minPrice === undefined || q.maxPrice === undefined || q.minPrice <= q.maxPrice, "minPrice cannot be greater than maxPrice");
export type PublicServiceQuery = z.infer<typeof publicServiceQuery>;

/** Legacy GET /service/all-services (kept for the old provider UI). */
export const legacyServiceQuery = z.object({
  search: z.string().optional(),
  minPrice: money.positive("minPrice must be greater than 0").optional(),
  maxPrice: money.positive("maxPrice must be greater than 0").optional(),
  availability: bool.optional(),
});

export const favoritesQuery = z.object({ page: z.string().optional(), limit: z.string().optional() }).strict();
const favoriteParam = z.object({ params: z.object({ serviceId: uuid }) });

/* ----------------------------------- admin ----------------------------------- */
export const adminServiceQuery = z.object({
  page: z.string().optional(), limit: z.string().optional(),
  search: z.string().trim().max(100).optional(),
  status: z.enum(["DRAFT", "PENDING_APPROVAL", "PUBLISHED", "SUSPENDED"]).optional(),
  categoryId: uuid.optional(),
  /** owner account id */
  providerId: uuid.optional(),
  businessId: uuid.optional(),
  flagged: bool.optional(),
  featured: bool.optional(),
  sortBy: z.enum(["createAt", "updatedAt", "title", "price", "status", "ratingAvg"]).default("createAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
}).strict();
export type AdminServiceQuery = z.infer<typeof adminServiceQuery>;

export const moderationQueueQuery = z.object({
  page: z.string().optional(), limit: z.string().optional(),
  /** pending = waiting for review, reported = suspended/flagged services */
  tab: z.enum(["pending", "reported"]).default("pending"),
  /** only services that failed at least one automatic check */
  flagged: bool.optional(),
}).strict();
export type ModerationQueueQuery = z.infer<typeof moderationQueueQuery>;

const reasonRequired = html(4000).refine((v) => stripHtml(v).length >= 3, "Please write a reason (at least 3 characters)");
const reasonOptional = html(4000);
const decisionRequired = z.object({ params: idParam.shape.params, body: z.object({ reason: reasonRequired }).strict() });
const decisionOptional = z.object({ params: idParam.shape.params, body: z.object({ reason: reasonOptional.optional() }).strict().default({}) });
const feature = z.object({ params: idParam.shape.params, body: z.object({ featured: z.boolean().optional() }).strict().default({}) });
const noteBody = z.object({ params: idParam.shape.params, body: z.object({ note: html(8000).refine((v) => stripHtml(v).length >= 1, "Write a note") }).strict() });

export const serviceValidation = {
  idParam, createService, updateService, availability, imageParams, reorderImages, favoriteParam,
  decisionRequired, decisionOptional, feature, noteBody,
};

export type CreateServiceDto = z.infer<typeof createBody>;
export type UpdateServiceDto = z.infer<typeof updateBody>;
export type GetAllServicesQueryDto = z.infer<typeof legacyServiceQuery>;
export type HighlightInput = z.infer<typeof highlight>;
