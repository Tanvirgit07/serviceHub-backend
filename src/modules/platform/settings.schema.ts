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
    currency: z.enum(["USD", "BDT", "INR", "EUR", "GBP", "AED"]),
    timezone: z.enum(["Asia/Dhaka", "UTC", "Asia/Kolkata", "Europe/London"]),
    language: z.enum(["English", "Bangla"]),
    logoUrl: z.string().trim().max(500).nullable().optional(),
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
  /** Cash on service: the guard rails (amounts are in the platform currency; 0 = no limit) */
  cash: z.object({
    /** largest order a customer may pay in cash */
    maxOrderAmount: z.number().min(0).max(10_000_000),
    /** a provider who owes the platform this much (commission from cash jobs) gets no NEW cash bookings until it is netted off */
    maxProviderDue: z.number().min(0).max(10_000_000),
    /** a customer with this many no-shows inside the window loses the cash option */
    maxNoShows: int(0, 50),
    noShowWindowDays: int(1, 365),
  }).strict(),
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
  crm: z.object({
    /** lifetime spend at or above this makes a customer VIP */
    vipSpend: z.number().min(1).max(10_000_000),
    /** a customer whose first (and only) order is this recent is NEW */
    newDays: int(1, 365),
    /** no order for this many days = AT_RISK */
    atRiskDays: int(1, 730),
    /** no order for this many days = LAPSED */
    lapsedDays: int(2, 1460),
  }).strict().refine((v) => v.lapsedDays > v.atRiskDays, { message: "Lapsed days must be greater than at-risk days", path: ["lapsedDays"] }),
  support: z.object({
    /** hours until a new ticket needs its first staff reply, by priority */
    ticketSlaHours: z.object({ LOW: int(1, 24 * 30), MEDIUM: int(1, 24 * 30), HIGH: int(1, 24 * 30), URGENT: int(1, 24 * 30) }).strict(),
    /** hours until a new dispute needs a staff decision */
    disputeSlaHours: int(1, 24 * 30),
    /** how long after an order ends a dispute can still be opened */
    disputeWindowDays: int(1, 365),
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
  general: { name: "ServiceHub", supportEmail: "ahmmedtanvir009@gmail.com", currency: "USD", timezone: "Asia/Dhaka", language: "English", logoUrl: null as string | null },
  commission: { defaultRate: 10, platformFee: 5, minPayout: 50, payoutSchedule: "weekly", taxRate: 0 },
  booking: { cancellationHours: 24, autoCompleteDays: 3, maxAdvanceDays: 30, requireProviderAccept: true, allowReschedule: true },
  payments: { card: true, bkash: true, nagad: true, cash: true },
  cash: { maxOrderAmount: 2000, maxProviderDue: 500, maxNoShows: 3, noShowWindowDays: 90 },
  notifications: { orderEmail: true, orderSms: false, payoutEmail: true, disputeEmail: true, marketing: false, weeklyReport: true },
  security: { require2fa: true, sessionMinutes: 120, minPasswordLength: 10, requireSymbols: true, lockoutAttempts: 5 },
  reviews: { editWindowDays: 7, flaggedKeywords: ["scam", "fraud", "fake", "spam", "stolen", "cheat", "idiot", "stupid"], autoFlag: true },
  crm: { vipSpend: 180, newDays: 60, atRiskDays: 30, lapsedDays: 90 },
  support: { ticketSlaHours: { LOW: 72, MEDIUM: 48, HIGH: 24, URGENT: 4 }, disputeSlaHours: 72, disputeWindowDays: 14 },
  maintenance: { enabled: false, message: "We are performing scheduled maintenance and will be back shortly." },
};

export const isSettingGroup = (v: string): v is SettingGroup => (SETTING_GROUPS as string[]).includes(v);
