import { z } from "zod";
import { sanitizeHtml } from "../../utils/sanitizeHtml.js";

const uuid = z.string().uuid("Invalid id");
const idParam = z.object({ params: z.object({ id: uuid }) });

const name = z.string().trim().min(2, "Name must be at least 2 characters").max(60);
const slug = z.string().trim().toLowerCase().min(2).max(70).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug may contain lowercase letters, numbers and single hyphens");
const html = (max: number) => z.string().max(max).transform((v) => sanitizeHtml(v));
/** Pasted link OR the Cloudinary URL returned by `POST /admin/categories/image`. https only. */
const imageUrl = z.string().trim().max(500).url("Enter a valid image link").refine((v) => v.startsWith("https://"), "Image link must start with https://");
const rate = z.number().min(0, "Commission must be between 0% and 50%").max(50, "Commission must be between 0% and 50%")
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "At most 2 decimal places");

const listQuery = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  search: z.string().trim().max(100).optional(),
  status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
}).strict();
export const categoryListQuery = listQuery;
export type CategoryListQuery = z.infer<typeof listQuery>;

export const requestListQuery = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
}).strict();
export type RequestListQuery = z.infer<typeof requestListQuery>;

const subIcon = z.string().trim().min(1).max(40).nullish();
const subDesc = z.string().trim().max(500).default("");
const subItem = z.object({ name, description: subDesc, icon: subIcon, image: imageUrl.nullish() }).strict();

const createSchema = z.object({
  body: z.object({
    name, slug: slug.optional(),
    description: html(5000).default(""),
    image: imageUrl.nullish(),
    status: z.enum(["ACTIVE", "INACTIVE"]).default("ACTIVE"),
    commissionRate: rate.nullish(),
    subCategories: z.array(z.union([name, subItem])).max(30).default([]),
  }).strict(),
});

const updateSchema = z.object({
  params: idParam.shape.params,
  body: z.object({
    name: name.optional(), slug: slug.optional(),
    description: html(5000).optional(),
    image: imageUrl.nullable().optional(),
    commissionRate: rate.nullable().optional(),
  }).strict().refine((b) => Object.keys(b).length > 0, "Send at least one field to update"),
});

const statusSchema = z.object({
  params: idParam.shape.params,
  body: z.object({ status: z.enum(["ACTIVE", "INACTIVE"]), force: z.boolean().optional() }).strict(),
});

const reorderSchema = z.object({ body: z.object({ ids: z.array(uuid).min(1).max(200) }).strict() });

const subParams = z.object({ params: z.object({ id: uuid, subId: uuid }) });
const subCreate = z.object({ params: idParam.shape.params, body: z.object({ name, description: subDesc, icon: subIcon, image: imageUrl.nullish() }).strict() });
const subUpdate = z.object({ params: subParams.shape.params, body: z.object({ name, description: subDesc.optional(), icon: subIcon, image: imageUrl.nullish() }).strict() });

const requestCreate = z.object({
  body: z.object({
    name,
    reason: html(2000).default(""),
    targetCategoryId: uuid.optional(),
    image: imageUrl.nullish(),
    icon: subIcon,
    suggestedSubCategories: z.array(name).max(15).default([]),
    suggestedItems: z.array(subItem).max(15).default([]),
  }).strict(),
});
const requestReview = z.object({
  params: idParam.shape.params,
  body: z.object({
    decision: z.enum(["approve", "reject"]),
    note: z.string().trim().max(1000).optional(),
    /** approve only: lets the admin fix the spelling before the category is created */
    name: name.optional(),
  }).strict().refine((b) => b.decision === "approve" || !!b.note, { message: "A note is required when rejecting", path: ["note"] }),
});

const toggleSchema = z.object({ params: idParam.shape.params, body: z.object({ enabled: z.boolean().optional() }).strict().default({}) });
const slugParam = z.object({ params: z.object({ slug: z.string().trim().toLowerCase().min(1).max(80) }) });

export const categoriesValidation = {
  idParam: z.object({ params: idParam.shape.params }), slugParam, createSchema, updateSchema, statusSchema, reorderSchema,
  subCreate, subUpdate, subParams, requestCreate, requestReview, toggleSchema,
};
