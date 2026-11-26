import { z } from "zod";
import { strongPassword } from "../auth/auth.validation.js";

const text = (max: number) => z.string().trim().min(1).max(max);

const updateProfileSchema = z.object({
  body: z.object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(80).optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    avatarUrl: z.string().trim().url("Avatar must be a valid URL").max(500).nullable().optional(),
  }).refine((b) => Object.keys(b).length > 0, "Nothing to update"),
});

const changePasswordSchema = z.object({
  body: z.object({
    currentPassword: z.string({ error: "Current password is required" }).min(1, "Current password is required"),
    newPassword: strongPassword,
  }).refine((b) => b.currentPassword !== b.newPassword, { message: "New password must be different from the current one", path: ["newPassword"] }),
});

const addressBody = z.object({
  label: text(40),
  line1: text(200),
  area: z.string().trim().max(100).nullable().optional(),
  city: text(80),
  isDefault: z.boolean().optional(),
});

const createAddressSchema = z.object({ body: addressBody });
const updateAddressSchema = z.object({
  params: z.object({ id: z.string().uuid("Invalid address id") }),
  body: addressBody.partial().refine((b) => Object.keys(b).length > 0, "Nothing to update"),
});
const addressParamSchema = z.object({ params: z.object({ id: z.string().uuid("Invalid address id") }) });

const toggles = (keys: readonly string[]) => z.object(Object.fromEntries(keys.map((k) => [k, z.boolean().optional()]))).strict();
export const NOTIFICATION_KEYS = ["booking", "payment", "messages", "promotions", "email", "sms", "push"] as const;
export const PRIVACY_KEYS = ["showProfile", "analytics"] as const;

const updatePreferencesSchema = z.object({
  body: z.object({ notifications: toggles(NOTIFICATION_KEYS).optional(), privacy: toggles(PRIVACY_KEYS).optional() })
    .refine((b) => b.notifications !== undefined || b.privacy !== undefined, "Nothing to update"),
});

export type UpdateProfileDto = z.infer<typeof updateProfileSchema>["body"];
export type ChangePasswordDto = z.infer<typeof changePasswordSchema>["body"];
export type AddressDto = z.infer<typeof addressBody>;
export type UpdatePreferencesDto = z.infer<typeof updatePreferencesSchema>["body"];

export const meValidation = { updateProfileSchema, changePasswordSchema, createAddressSchema, updateAddressSchema, addressParamSchema, updatePreferencesSchema };
