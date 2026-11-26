import { logger } from "./logger.js";

export interface AuditEvent {
  /** who did it */
  actorId: string;
  actorRole: string;
  /** what happened, e.g. "business.verify", "settings.update" */
  action: string;
  /** what it happened to */
  entityType: string;
  entityId?: string;
  entityLabel?: string;
  /** extra non-sensitive details (before/after values, reason) */
  metadata?: Record<string, unknown>;
  ip?: string;
  userAgent?: string;
  requestId?: string;
}

/**
 * Records an administrative action.
 * Phase 0: writes a structured log line only. Phase 2 swaps the body for an `AuditLog` table insert —
 * call sites never change, so every admin mutation should already call `audit(...)`.
 */
export const audit = async (event: AuditEvent): Promise<void> => {
  logger.info("audit", {
    audit: true,
    actorId: event.actorId,
    actorRole: event.actorRole,
    action: event.action,
    entityType: event.entityType,
    entityId: event.entityId,
    entityLabel: event.entityLabel,
    requestId: event.requestId,
  });
};

import type { Request } from "express";

/** Convenience wrapper: fills actor / ip / user-agent / request id from the Express request. */
export const auditFromRequest = (
  req: Request,
  event: Omit<AuditEvent, "actorId" | "actorRole" | "ip" | "userAgent" | "requestId">,
) =>
  audit({
    ...event,
    actorId: req.user?.id ?? "unknown",
    actorRole: req.user?.role ?? "unknown",
    ip: req.ip,
    userAgent: req.get("user-agent") ?? undefined,
    requestId: req.id,
  });
