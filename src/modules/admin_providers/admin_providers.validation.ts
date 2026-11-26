import { z } from "zod";
import { sanitizeHtml } from "../../utils/sanitizeHtml.js";

const idParam = z.object({ id: z.string().uuid("Invalid id") });

export const providerListQuery = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  search: z.string().trim().max(100).optional(),
  status: z.enum(["ACTIVE", "INACTIVE", "SUSPENDED"]).optional(),
  sortBy: z.enum(["name", "email", "createdAt", "lastActiveAt", "status"]).default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
}).strict();

const statusSchema = z.object({
  params: idParam,
  body: z.object({
    status: z.enum(["ACTIVE", "INACTIVE", "SUSPENDED"]),
    reason: z.string().trim().max(4000).optional().transform((v) => (v ? sanitizeHtml(v) : undefined)),
  }),
});

export type ProviderListQuery = z.infer<typeof providerListQuery>;
export const adminProvidersValidation = { idParam: z.object({ params: idParam }), statusSchema };
