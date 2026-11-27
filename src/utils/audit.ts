import type { Request } from "express";
import type { Prisma } from "../generated/prisma/client.js";
import type { AuditCategory } from "../generated/prisma/enums.js";
import { prisma } from "../config/prisma.js";
import { logger } from "./logger.js";

export interface AuditEvent {
  /** who did it (null/undefined for unauthenticated events such as a failed sign-in) */
  actorId?: string | null;
  actorRole: string;
  /** shown instead of the account name when there is no account (e.g. the e-mail that failed to sign in) */
  actorName?: string;
  /** machine key, e.g. "customer.suspended", "settings.update" */
  action: string;
  /** readable sentence for the UI; derived from `action` when omitted */
  summary?: string;
  category?: AuditCategory;
  /** what it happened to */
  entityType: string;
  entityId?: string;
  entityLabel?: string;
  /** state before / after the change (only the fields that changed) */
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  /** extra non-sensitive details (reason, counts) */
  metadata?: Record<string, unknown>;
  ip?: string;
  userAgent?: string;
  requestId?: string;
}

const CATEGORY_BY_PREFIX: Record<string, AuditCategory> = {
  customer: "USER", provider: "USER", staff: "USER", role: "USER", user: "USER",
  business: "BUSINESS", service: "SERVICE", category: "SERVICE", category_request: "SERVICE", order: "ORDER",
  payment: "FINANCE", refund: "FINANCE", payout: "FINANCE", commission: "FINANCE",
  settings: "SETTINGS", auth: "AUTH",
};

const VERBS: Record<string, string> = {
  active: "Activated", inactive: "Deactivated", suspended: "Suspended", delete: "Deleted", create: "Created",
  update: "Updated", reorder: "Reordered", invite: "Invited", reinvite: "Re-invited", signin: "Signed in", signin_failed: "Failed sign in",
};

export const categoryFor = (action: string): AuditCategory => CATEGORY_BY_PREFIX[action.split(".")[0] ?? ""] ?? "OTHER";

export const summaryFor = (action: string, entityType: string): string => {
  const verb = action.split(".").slice(1).join(".");
  const bulk = verb.startsWith("bulk_");
  const base = VERBS[bulk ? verb.slice(5) : verb];
  if (!base) return action;
  return bulk ? `${base} multiple ${entityType.toLowerCase()}s` : `${base} ${entityType.toLowerCase()}`;
};

const SENSITIVE = /pass(word)?|token|secret|authorization|otp/i;

/** Removes secrets before anything is persisted. Never store credentials in the audit trail. */
export const redact = (value: unknown, depth = 0): unknown => {
  if (value === null || typeof value !== "object" || depth > 6) return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SENSITIVE.test(k) ? "[redacted]" : redact(v, depth + 1)]),
  );
};

const asJson = (v: unknown): Prisma.InputJsonValue | undefined => (v === undefined || v === null ? undefined : (redact(v) as Prisma.InputJsonValue));
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Records an administrative action in the `AuditLog` table.
 * Auditing must never break the request that triggered it: failures are logged and swallowed.
 */
export const audit = async (event: AuditEvent): Promise<void> => {
  try {
    // staff.update & co. already pass before/after inside metadata — promote them to the real columns.
    const before = event.before ?? (isRecord(event.metadata?.before) ? event.metadata.before : undefined);
    const after = event.after ?? (isRecord(event.metadata?.after) ? event.metadata.after : undefined);
    let metadata = event.metadata;
    if (metadata && (metadata.before !== undefined || metadata.after !== undefined)) {
      const { before: _b, after: _a, ...rest } = metadata;
      metadata = Object.keys(rest).length ? rest : undefined;
    }

    let actorName = event.actorName;
    if (!actorName && event.actorId) {
      actorName = (await prisma.account.findUnique({ where: { id: event.actorId }, select: { name: true } }))?.name;
    }

    await prisma.auditLog.create({
      data: {
        actorId: event.actorId ?? null,
        actorName: actorName ?? "System",
        actorRole: event.actorRole,
        action: event.action,
        summary: event.summary ?? summaryFor(event.action, event.entityType),
        category: event.category ?? categoryFor(event.action),
        entityType: event.entityType,
        entityId: event.entityId,
        entityLabel: event.entityLabel,
        before: asJson(before),
        after: asJson(after),
        metadata: asJson(metadata),
        ip: event.ip,
        userAgent: event.userAgent?.slice(0, 300),
        requestId: event.requestId,
      },
    });
  } catch (err) {
    logger.error("audit write failed", { action: event.action, requestId: event.requestId, error: err instanceof Error ? err.message : "unknown" });
  }
};

/** Convenience wrapper: fills actor / ip / user-agent / request id from the Express request. */
export const auditFromRequest = (
  req: Request,
  event: Omit<AuditEvent, "actorId" | "actorRole" | "ip" | "userAgent" | "requestId">,
) =>
  audit({
    ...event,
    actorId: req.user?.id ?? null,
    actorRole: req.user?.role ?? "unknown",
    ip: req.ip,
    userAgent: req.get("user-agent") ?? undefined,
    requestId: req.id,
  });
