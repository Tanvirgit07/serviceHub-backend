import { z } from "zod";

const idParam = z.object({ params: z.object({ id: z.string().uuid("Invalid id") }) });
const date = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "Invalid date");

export const AUDIT_CATEGORIES = ["USER", "BUSINESS", "SERVICE", "ORDER", "FINANCE", "SETTINGS", "AUTH", "OTHER"] as const;

export const auditListQuery = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  search: z.string().trim().max(100).optional(),
  actorId: z.string().uuid().optional(),
  action: z.string().trim().max(80).optional(),
  category: z.enum(AUDIT_CATEGORIES).optional(),
  entityType: z.string().trim().max(60).optional(),
  entityId: z.string().trim().max(80).optional(),
  from: date.optional(),
  to: date.optional(),
  sortBy: z.enum(["createdAt", "action", "category", "actorName"]).default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
}).strict();

export type AuditListQuery = z.infer<typeof auditListQuery>;
export const adminAuditValidation = { idParam };
