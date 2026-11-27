import type { Role, TicketPriority } from "../../generated/prisma/enums.js";
import { stripHtml, sanitizeHtml } from "../../utils/sanitizeHtml.js";
import { getSetting } from "../platform/platform.service.js";

export const TICKET_CATEGORIES: Record<"CUSTOMER" | "PROVIDER", readonly string[]> = {
  CUSTOMER: ["Booking", "Payment", "Provider conduct", "Account", "Technical", "Other"],
  PROVIDER: ["Payouts", "Verification", "Orders", "Customer dispute", "Subscription", "Technical issue", "Other"],
};
export const PRIORITIES = ["LOW", "MEDIUM", "HIGH", "URGENT"] as const;
export const TICKET_STATUSES = ["OPEN", "IN_REVIEW", "RESOLVED", "CLOSED"] as const;
export const DISPUTE_REASONS = ["LATE_ARRIVAL", "POOR_QUALITY", "NO_SHOW", "OVERCHARGE", "DAMAGE", "OTHER"] as const;
export const DISPUTE_STATUSES = ["OPEN", "UNDER_REVIEW", "ESCALATED", "RESOLVED"] as const;
export const DISPUTE_REASON_LABEL: Record<(typeof DISPUTE_REASONS)[number], string> = {
  LATE_ARRIVAL: "Late arrival", POOR_QUALITY: "Poor quality", NO_SHOW: "No-show", OVERCHARGE: "Overcharge", DAMAGE: "Damage", OTHER: "Other",
};
/** reasons that usually involve money or safety start at HIGH priority */
export const DISPUTE_PRIORITY: Record<(typeof DISPUTE_REASONS)[number], TicketPriority> = {
  LATE_ARRIVAL: "MEDIUM", POOR_QUALITY: "MEDIUM", NO_SHOW: "HIGH", OVERCHARGE: "HIGH", DAMAGE: "HIGH", OTHER: "MEDIUM",
};

const HOUR = 3_600_000;
export const ticketSlaDue = async (priority: TicketPriority, from = new Date()) => new Date(from.getTime() + (await getSetting("support")).ticketSlaHours[priority] * HOUR);
export const disputeSlaDue = async (from = new Date()) => new Date(from.getTime() + (await getSetting("support")).disputeSlaHours * HOUR);

/** Rich text from the editor: sanitized on write; must still contain text. */
export const cleanHtml = (v: string) => sanitizeHtml(v).trim();
export const hasText = (html: string, min: number) => stripHtml(html).trim().length >= min;
export const preview = (html: string, n = 140) => { const t = stripHtml(html).replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n).trimEnd()}…` : t; };

export type Attachment = { url: string; name: string };
/** Only files we uploaded ourselves (Cloudinary) can be attached — never an arbitrary URL. */
export const CLOUDINARY_PREFIX = "https://res.cloudinary.com/";
export const asAttachments = (v: unknown): Attachment[] => (Array.isArray(v) ? (v as Attachment[]).filter((a) => a && typeof a.url === "string" && typeof a.name === "string") : []);

export const nameOf = async (prismaLike: { account: { findUnique: (a: { where: { id: string }; select: { name: true } }) => Promise<{ name: string } | null> } }, id: string) => (await prismaLike.account.findUnique({ where: { id }, select: { name: true } }))?.name ?? "ServiceHub";

export const roleLabel = (r: Role) => (r === "ADMIN" ? "Support" : r === "PROVIDER" ? "Provider" : "Customer");
export const isOverdue = (slaDueAt: Date, open: boolean, now = Date.now()) => open && slaDueAt.getTime() < now;
