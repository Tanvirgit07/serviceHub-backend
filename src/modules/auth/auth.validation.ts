import { z } from "zod";

const signupSchema = z.object({
  body: z.object({
    name: z.string({
      error: "Name is required",
    }).min(2, "Name must be at least 2 characters"),
    email: z.string({
      error: "Email is required",
    }).email("Invalid email address"),
    password: z.string({
      error: "Password is required",
    }).min(6, "Password must be at least 6 characters"),
    role: z.enum(["CUSTOMER", "PROVIDER"]).optional(),
  }),
});

const signinSchema = z.object({
  body: z.object({
    email: z.string({
      error: "Email is required",
    }).email("Invalid email address"),
    password: z.string({
      error: "Password is required",
    }).min(1, "Password is required"),
  }),
});

const refreshTokenSchema = z.object({
  body: z.object({
    refreshToken: z.string({
      error: "Refresh token is required",
    }).min(1, "Refresh token is required"),
  }),
});

// Policy used for every NEW password (reset, change, invited staff): 8+ chars with a letter and a digit.
export const strongPassword = z
  .string({ error: "Password is required" })
  .min(8, "Password must be at least 8 characters")
  .max(128, "Password is too long")
  .regex(/[A-Za-z]/, "Password must contain a letter")
  .regex(/\d/, "Password must contain a number");

const forgotPasswordSchema = z.object({
  body: z.object({ email: z.string({ error: "Email is required" }).email("Invalid email address") }),
});

const resetPasswordSchema = z.object({
  body: z.object({
    token: z.string({ error: "Reset token is required" }).min(20, "Invalid reset token").max(200),
    password: strongPassword,
  }),
});

const acceptStaffInviteSchema = z.object({
  body: z.object({
    token: z.string({ error: "Invitation token is required" }).min(20, "Invalid invitation token").max(200),
    password: strongPassword,
    name: z.string().trim().min(2).max(80).optional(),
    phone: z.string().trim().min(6).max(30).optional(),
  }),
});

// DTO types — inferred directly from Zod schemas
// Schema পরিবর্তন হলে এই types automatically update হয়
export type SignupDto            = z.infer<typeof signupSchema>["body"];
export type SigninDto            = z.infer<typeof signinSchema>["body"];
export type RefreshTokenDto      = z.infer<typeof refreshTokenSchema>["body"];
export type AcceptStaffInviteDto = z.infer<typeof acceptStaffInviteSchema>["body"];
export type ForgotPasswordDto = z.infer<typeof forgotPasswordSchema>["body"];
export type ResetPasswordDto = z.infer<typeof resetPasswordSchema>["body"];

export const authValidation = {
  signupSchema,
  signinSchema,
  refreshTokenSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  acceptStaffInviteSchema,
};
