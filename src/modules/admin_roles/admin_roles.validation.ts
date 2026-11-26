import { z } from "zod";
import { sanitizeHtml } from "../../utils/sanitizeHtml.js";
import { ACTIONS, MODULES } from "./permissions.js";

const idParam = z.object({ id: z.string().uuid("Invalid role id") });

const actionMap = z.object(Object.fromEntries(ACTIONS.map((a) => [a, z.boolean().optional()]))).partial();
const permissionsInput = z.object(Object.fromEntries(MODULES.map((m) => [m, actionMap.optional()]))).partial();

const description = z.string().trim().max(2000).transform((v) => sanitizeHtml(v));

const createSchema = z.object({
  body: z.object({
    name: z.string().trim().min(2, "Role name must be at least 2 characters").max(40),
    description: description.optional().default(""),
    permissions: permissionsInput.optional(),
    copyFromId: z.string().uuid().optional(),
  }),
});

const updateSchema = z.object({
  params: idParam,
  body: z.object({
    name: z.string().trim().min(2).max(40).optional(),
    description: description.optional(),
    permissions: permissionsInput.optional(),
  }).refine((b) => Object.keys(b).length > 0, "Nothing to update"),
});

export const adminRolesValidation = { idParam: z.object({ params: idParam }), createSchema, updateSchema };
export type CreateRoleDto = z.infer<typeof createSchema>["body"];
export type UpdateRoleDto = z.infer<typeof updateSchema>["body"];
