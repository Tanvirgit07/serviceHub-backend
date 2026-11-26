import { z } from "zod";

const idParam = z.object({ id: z.string().uuid("Invalid id") });

export const staffListQuery = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  search: z.string().trim().max(100).optional(),
  status: z.enum(["ACTIVE", "INACTIVE", "INVITED"]).optional(),
  roleId: z.string().uuid().optional(),
  sortBy: z.enum(["name", "email", "createdAt", "lastActiveAt", "status"]).default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
}).strict();

const createSchema = z.object({
  body: z.object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(80),
    email: z.string({ error: "Email is required" }).trim().email("Invalid email address"),
    roleId: z.string({ error: "Role is required" }).uuid("Invalid role"),
  }),
});

const updateSchema = z.object({
  params: idParam,
  body: z.object({
    name: z.string().trim().min(2).max(80).optional(),
    roleId: z.string().uuid().optional(),
    status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
  }).refine((b) => Object.keys(b).length > 0, "Nothing to update"),
});

export type StaffListQuery = z.infer<typeof staffListQuery>;
export type CreateStaffDto = z.infer<typeof createSchema>["body"];
export type UpdateStaffDto = z.infer<typeof updateSchema>["body"];
export const adminStaffValidation = { idParam: z.object({ params: idParam }), createSchema, updateSchema };
