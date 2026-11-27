import { createHash } from "node:crypto";
import type { Request } from "express";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import { logger } from "../../utils/logger.js";

const BOT = /bot|crawl|spider|preview|monitor|curl|wget|headless/i;
const salt = createHash("sha256").update(`service-views:${env.jwt.accessSecret}`).digest("hex").slice(0, 16);

/** Stable but anonymous: the signed-in user id, or IP + browser, hashed with a server-side salt. Never stored raw. */
export const viewerKey = (req: Pick<Request, "user" | "ip" | "headers">) =>
  createHash("sha256").update(`${salt}|${req.user ? `u:${req.user.id}` : `a:${req.ip ?? ""}|${req.headers["user-agent"] ?? ""}`}`).digest("hex").slice(0, 32);

/**
 * Counts one view of a public service page — at most once per viewer per service per day. Best effort: it never fails the request,
 * ignores crawlers, and doesn't count the owner (or admins) looking at their own listing.
 */
export const trackServiceView = async (req: Request, serviceId: string): Promise<void> => {
  try {
    if (BOT.test(String(req.headers["user-agent"] ?? ""))) return;
    if (req.user?.role === "ADMIN") return;
    const s = await prisma.service.findUnique({ where: { id: serviceId }, select: { providerId: true } });
    if (!s || s.providerId === req.user?.id) return;
    const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    await prisma.serviceView.createMany({ data: [{ serviceId, providerId: s.providerId, viewerKey: viewerKey(req), viewDate: today }], skipDuplicates: true });
  } catch (e) { logger.warn("service view not recorded", { error: e instanceof Error ? e.message : "unknown" }); }
};
