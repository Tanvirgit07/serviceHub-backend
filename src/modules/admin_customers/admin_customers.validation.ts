import { z } from "zod";
import { sanitizeHtml } from "../../utils/sanitizeHtml.js";

const idParam = z.object({ id: z.string().uuid("Invalid id") });
const reason = z.string().trim().max(4000).optional().transform((v) => (v ? sanitizeHtml(v) : undefined));

export const customerListQuery = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  search: z.string().trim().max(100).optional(),
  status: z.enum(["ACTIVE", "INACTIVE", "SUSPENDED"]).optional(),
  city: z.string().trim().max(80).optional(),
  sortBy: z.enum(["name", "email", "createdAt", "lastActiveAt", "status"]).default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
}).strict();

const statusSchema = z.object({
  params: idParam,
  body: z.object({ status: z.enum(["ACTIVE", "INACTIVE", "SUSPENDED"]), reason }),
});

const bulkStatusSchema = z.object({
  body: z.object({
    ids: z.array(z.string().uuid()).min(1, "Select at least one customer").max(200),
    status: z.enum(["ACTIVE", "INACTIVE", "SUSPENDED"]),
    reason,
  }),
});

const deleteSchema = z.object({ params: idParam, body: z.object({ reason }).optional() });

export type CustomerListQuery = z.infer<typeof customerListQuery>;
export const adminCustomersValidation = { idParam: z.object({ params: idParam }), statusSchema, bulkStatusSchema, deleteSchema };
