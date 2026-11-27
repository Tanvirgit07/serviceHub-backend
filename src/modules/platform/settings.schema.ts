import { z } from "zod";
import { sanitizeHtml, stripHtml } from "../../utils/sanitizeHtml.js";

/**
 * Platform settings: one JSON document per group. Later phases read them through `getSetting(group)`.
 * Shapes mirror the admin Settings page. Money values are whole currency units (the ledger in Phase 7 converts).
 */
const int = (min: number, max: number) => z.number().int().min(min).max(max);

export const SETTING_SCHEMAS = {
  general: z.object({
    name: z.string().trim().min(1).max(80),
    supportEmail: z.string().trim().toLowerCase().email().max(120),
    currency: z.enum(["USD", "BDT", "EUR", "GBP"]),
    timezone: z.enum(["Asia/Dhaka", "UTC", "Asia/Kolkata", "Europe/London"]),
    language: z.enum(["English", "Bangla"]),
  }).strict(),
  commission: z.object({
    defaultRate: z.number().min(0).max(50),
    platformFee: z.number().min(0).max(10_000),
    minPayout: z.number().min(0).max(1_000_000),
    payoutSchedule: z.enum(["daily", "weekly", "biweekly", "monthly"]),
    taxRate: z.number().min(0).max(100),
  }).strict(),
  booking: z.object({
    cancellationHours: int(0, 24 * 30),
    autoCompleteDays: int(1, 60),
    maxAdvanceDays: int(1, 365),
    requireProviderAccept: z.boolean(),
    allowReschedule: z.boolean(),
  }).strict(),
  payments: z.object({ card: z.boolean(), bkash: z.boolean(), nagad: z.boolean(), cash: z.boolean() }).strict()
    .refine((v) => Object.values(v).some(Boolean), "At least one payment method must stay enabled"),
  notifications: z.object({
    orderEmail: z.boolean(), orderSms: z.boolean(), payoutEmail: z.boolean(),
    disputeEmail: z.boolean(), marketing: z.boolean(), weeklyReport: z.boolean(),
  }).strict(),
  security: z.object({
    require2fa: z.boolean(),
    sessionMinutes: int(5, 24 * 60),
    minPasswordLength: int(6, 128),
    requireSymbols: z.boolean(),
    lockoutAttempts: int(3, 20),
  }).strict(),
  reviews: z.object({
    /** days after posting during which the customer may edit or delete their review (0 = never) */
    editWindowDays: int(0, 365),
    /** lower-cased, trimmed, de-duplicated; a review containing one of them is held back as FLAGGED */
    flaggedKeywords: z.array(z.string().trim().toLowerCase().min(2).max(40)).max(100).transform((v) => [...new Set(v)]),
    autoFlag: z.boolean(),
  }).strict(),
  maintenance: z.object({
    enabled: z.boolean(),
    // Written by a rich-text editor → sanitize on WRITE.
    message: z.string().max(5000).transform((v) => sanitizeHtml(v)).refine((v) => stripHtml(v).trim().length <= 1000, "Message is too long"),
  }).strict(),
} as const;

export type SettingGroup = keyof typeof SETTING_SCHEMAS;
export const SETTING_GROUPS = Object.keys(SETTING_SCHEMAS) as SettingGroup[];
export type Settings = { [G in SettingGroup]: z.infer<(typeof SETTING_SCHEMAS)[G]> };

export const SETTING_DEFAULTS: Settings = {
  general: { name: "ServiceHub", supportEmail: "support@servicehub.com", currency: "USD", timezone: "Asia/Dhaka", language: "English" },
  commission: { defaultRate: 10, platformFee: 5, minPayout: 50, payoutSchedule: "weekly", taxRate: 0 },
  booking: { cancellationHours: 24, autoCompleteDays: 3, maxAdvanceDays: 30, requireProviderAccept: true, allowReschedule: true },
  payments: { card: true, bkash: true, nagad: true, cash: true },
  notifications: { orderEmail: true, orderSms: false, payoutEmail: true, disputeEmail: true, marketing: false, weeklyReport: true },
  security: { require2fa: true, sessionMinutes: 120, minPasswordLength: 10, requireSymbols: true, lockoutAttempts: 5 },
  reviews: { editWindowDays: 7, flaggedKeywords: ["scam", "fraud", "fake", "spam", "stolen", "cheat", "idiot", "stupid"], autoFlag: true },
  maintenance: { enabled: false, message: "We are performing scheduled maintenance and will be back shortly." },
};

export const isSettingGroup = (v: string): v is SettingGroup => (SETTING_GROUPS as string[]).includes(v);
