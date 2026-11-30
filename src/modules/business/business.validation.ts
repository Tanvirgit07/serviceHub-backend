import { z } from "zod";
import { sanitizeHtml } from "../../utils/sanitizeHtml.js";

const uuid = z.string().uuid("Invalid id");
export const idParam = z.object({ params: z.object({ id: uuid }) });
const html = (max: number) => z.string().max(max).transform((v) => sanitizeHtml(v));
const phone = z.string().trim().min(6, "Enter a valid phone number").max(30);
const email = z.string().trim().toLowerCase().email().max(120);

/* ------------------------------ provider: profile ------------------------------ */
export const profileBody = z.object({
  businessType: z.enum(["INDIVIDUAL", "COMPANY"]).optional(),
  businessName: z.string().trim().min(2, "Business name must be at least 2 characters").max(100),
  description: html(8000).nullish(),
  phone,
  address: z.string().trim().min(3, "Enter the business address").max(250),
  nidNumber: z.string().trim().min(5, "Enter a valid NID number").max(40).nullish(),
  tradeLicenseNumber: z.string().trim().min(3, "Enter a valid trade license number").max(60).nullish(),
  categoryId: uuid.nullish(),
  city: z.string().trim().min(2).max(80).nullish(),
  employees: z.number().int().min(0).max(100000).nullish(),
  experienceYears: z.number().int().min(0).max(80).nullish(),
  serviceAreas: z.array(z.string().trim().min(1).max(60)).max(40).transform((a) => { const seen = new Set<string>(); return a.filter((x) => (seen.has(x.toLowerCase()) ? false : (seen.add(x.toLowerCase()), true))); }).optional(),
  isAcceptingOrders: z.boolean().optional(),
}).strict();
const profileUpdate = z.object({ body: profileBody.partial().refine((b) => Object.keys(b).length > 0, "Send at least one field") });

const documentBody = z.object({ type: z.enum(["TRADE_LICENSE", "NID", "TIN", "OTHER"]) }).strict();
const documentUpload = z.object({ body: documentBody });

/* ------------------------------ provider: settings ------------------------------ */
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");
export const WEEK_DAYS = ["Saturday", "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] as const;
const day = z.object({ open: z.boolean(), from: hhmm, to: hhmm }).strict().refine((d) => !d.open || d.from < d.to, "Closing time must be after opening time");

export const settingsSchema = z.object({
  hours: z.object(Object.fromEntries(WEEK_DAYS.map((d) => [d, day])) as Record<(typeof WEEK_DAYS)[number], typeof day>).strict(),
  booking: z.object({
    autoAccept: z.boolean(), minNoticeHours: z.number().int().min(0).max(720), maxPerDay: z.number().int().min(1).max(100),
    cancellationHours: z.number().int().min(0).max(720), bufferMinutes: z.number().int().min(0).max(480),
  }).strict(),
  pricing: z.object({ currency: z.enum(["USD", "BDT"]), taxPercent: z.number().min(0).max(100), showFeeBreakdown: z.boolean(), travelFee: z.number().min(0).max(100000) }).strict(),
  payments: z.object({ card: z.boolean(), bkash: z.boolean(), nagad: z.boolean(), cash: z.boolean() }).strict()
    .refine((p) => Object.values(p).some(Boolean), "Accept at least one payment method"),
  notifications: z.object({
    newOrder: z.boolean(), orderUpdates: z.boolean(), payouts: z.boolean(), reviews: z.boolean(), marketing: z.boolean(), email: z.boolean(), sms: z.boolean(),
  }).strict(),
}).strict();
export type BusinessSettingsValue = z.infer<typeof settingsSchema>;
const settingsUpdate = z.object({ body: settingsSchema });

export const DEFAULT_BUSINESS_SETTINGS: BusinessSettingsValue = {
  hours: Object.fromEntries(WEEK_DAYS.map((d) => [d, { open: d !== "Friday", from: "09:00", to: d === "Thursday" ? "17:00" : "20:00" }])) as BusinessSettingsValue["hours"],
  booking: { autoAccept: false, minNoticeHours: 12, maxPerDay: 8, cancellationHours: 24, bufferMinutes: 30 },
  pricing: { currency: "USD", taxPercent: 0, showFeeBreakdown: true, travelFee: 0 },
  payments: { card: true, bkash: true, nagad: true, cash: true },
  notifications: { newOrder: true, orderUpdates: true, payouts: true, reviews: true, marketing: false, email: true, sms: true },
};

/* ------------------------------- provider: staff ------------------------------- */
export const STAFF_ROLE_VALUES = [
  "MANAGER", "TECHNICIAN", "CLEANER", "SUPPORT",
  "PLUMBER", "ELECTRICIAN", "PAINTER", "CARPENTER", "APPLIANCE_TECH", "HELPER", "SPECIALIST",
] as const;
export const STAFF_PAY_TYPES = ["FIXED_MONTHLY", "FIXED_DAILY", "PERCENTAGE", "PER_JOB"] as const;

const staffBody = z.object({
  name: z.string().trim().min(2).max(80),
  role: z.enum(STAFF_ROLE_VALUES),
  skills: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  phone: phone.nullish(),
  email: email.nullish(),
  status: z.enum(["ACTIVE", "ON_LEAVE", "INACTIVE"]).default("ACTIVE"),
  payType: z.enum(STAFF_PAY_TYPES).default("FIXED_MONTHLY"),
  payAmount: z.number().min(0).max(1000000).default(0),
  avatarUrl: z.string().trim().url().max(500).refine((v) => v.startsWith("https://"), "Photo link must start with https://").nullish(),
}).strict().refine((b) => b.payType !== "PERCENTAGE" || b.payAmount <= 100, {
  message: "Percentage pay cannot exceed 100%",
  path: ["payAmount"],
});
const staffCreate = z.object({ body: staffBody });
const staffUpdate = z.object({
  params: idParam.shape.params,
  body: z.object({
    name: z.string().trim().min(2).max(80).optional(),
    role: z.enum(STAFF_ROLE_VALUES).optional(),
    skills: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
    phone: phone.nullish(),
    email: email.nullish(),
    status: z.enum(["ACTIVE", "ON_LEAVE", "INACTIVE"]).optional(),
    payType: z.enum(STAFF_PAY_TYPES).optional(),
    payAmount: z.number().min(0).max(1000000).optional(),
    avatarUrl: z.string().trim().url().max(500).refine((v) => v.startsWith("https://"), "Photo link must start with https://").nullish(),
  }).strict().refine((b) => Object.keys(b).length > 0, "Send at least one field")
    .refine((b) => b.payType !== "PERCENTAGE" || b.payAmount === undefined || b.payAmount <= 100, {
      message: "Percentage pay cannot exceed 100%",
      path: ["payAmount"],
    }),
});
const staffPayout = z.object({
  params: idParam.shape.params,
  body: z.object({
    mode: z.enum(["SETTLE_EARNINGS", "SALARY", "BONUS"]),
    amount: z.number().positive().max(1000000).optional(),
    note: z.string().trim().max(300).optional(),
  }).strict().refine((b) => b.mode === "SETTLE_EARNINGS" || (b.amount !== undefined && b.amount > 0), {
    message: "Amount is required for salary or bonus payouts",
    path: ["amount"],
  }),
});

/* ---------------------------------- admin ---------------------------------- */
export const adminBusinessQuery = z.object({
  page: z.string().optional(), limit: z.string().optional(),
  search: z.string().trim().max(100).optional(),
  status: z.enum(["PENDING", "VERIFIED", "REJECTED", "SUSPENDED"]).optional(),
  categoryId: uuid.optional(),
  city: z.string().trim().max(80).optional(),
  sortBy: z.enum(["createAt", "businessName", "status", "verifiedAt"]).default("createAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
}).strict();
export type AdminBusinessQuery = z.infer<typeof adminBusinessQuery>;

export const verificationQuery = z.object({
  page: z.string().optional(), limit: z.string().optional(),
  status: z.enum(["PENDING", "VERIFIED", "REJECTED", "SUSPENDED"]).default("PENDING"),
}).strict();
export type VerificationQuery = z.infer<typeof verificationQuery>;

const note = z.string().trim().max(4000).transform((v) => sanitizeHtml(v));
const decisionNoteOptional = z.object({ params: idParam.shape.params, body: z.object({ note: note.optional() }).strict().default({}) });
/** reject & suspend must explain themselves (the provider sees this). */
const decisionNoteRequired = z.object({
  params: idParam.shape.params,
  body: z.object({ note: note.refine((v) => v.replace(/<[^>]*>/g, "").trim().length >= 3, "Please write a reason (at least 3 characters)") }).strict(),
});
const notesUpdate = z.object({ params: idParam.shape.params, body: z.object({ note: html(8000) }).strict() });

export const businessValidation = {
  idParam, profileUpdate, documentUpload, settingsUpdate, staffCreate, staffUpdate, staffPayout, decisionNoteOptional, decisionNoteRequired, notesUpdate,
};
