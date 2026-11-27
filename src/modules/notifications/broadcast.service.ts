import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";
import { DEFAULT_PREFERENCES } from "../me/me.service.js";
import { enqueueEmail } from "./outbox.js";
import { publish, sseHub } from "./realtime.js";
import { toNotificationDto, unreadCount } from "./notify.js";

export const AUDIENCES = ["ALL", "CUSTOMERS", "PROVIDERS", "ADMINS"] as const;
export type Audience = (typeof AUDIENCES)[number];
const ROLES: Record<Audience, ("CUSTOMER" | "PROVIDER" | "ADMIN")[]> = { ALL: ["CUSTOMER", "PROVIDER"], CUSTOMERS: ["CUSTOMER"], PROVIDERS: ["PROVIDER"], ADMINS: ["ADMIN"] };
const PAGE = 500;
const plain = (v: string, max: number) => stripHtml(v).replace(/[<>]/g, "").trim().slice(0, max);

/** Sends an announcement to everyone in `audience` (active accounts only), in batches. The in-app entry is always created; e-mail only for people who have e-mail switched on. */
const send = async (adminId: string, input: { title: string; body: string; href?: string | null; audience: Audience; channels: ("in_app" | "email")[] }) => {
  const title = plain(input.title, 140); const body = plain(input.body, 500);
  const roles = ROLES[input.audience];
  const where = { role: { in: roles }, status: "ACTIVE" as const, deletedAt: null };
  let cursor: string | undefined; let recipients = 0; let emails = 0;
  for (;;) {
    const accounts = await prisma.account.findMany({
      where, orderBy: { id: "asc" }, take: PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, email: true, role: true, preferences: { select: { notifications: true } } },
    });
    if (!accounts.length) break;
    cursor = accounts[accounts.length - 1]!.id;
    if (input.channels.includes("in_app")) {
      const created = await prisma.notification.createManyAndReturn({ data: accounts.map((a) => ({ userId: a.id, type: "SYSTEM" as const, title, body, href: input.href ?? null, event: "broadcast" })) });
      for (const n of created) { publish(n.userId, "notification", toNotificationDto(n)); }
      // only people with an open stream need the fresh counter pushed (everyone else reads it on their next request)
      for (const a of accounts) if (sseHub.connections(a.id) > 0) publish(a.id, "unread", { notifications: await unreadCount(a.id) });
    }
    if (input.channels.includes("email")) {
      for (const a of accounts) {
        const prefs = { ...DEFAULT_PREFERENCES.notifications, ...((a.preferences?.notifications as object | null) ?? {}) };
        if (prefs.email === false || !a.email) continue;
        const base = a.role === "ADMIN" ? env.adminUrl : env.appUrl;
        await enqueueEmail({ userId: a.id, to: a.email, subject: title, body: `${body}${input.href ? `\n\nOpen: ${base}${input.href}` : ""}\n\n— ServiceHub` });
        emails++;
      }
    }
    recipients += accounts.length;
    if (accounts.length < PAGE) break;
  }
  const row = await prisma.broadcast.create({ data: { title, body, href: input.href ?? null, audience: input.audience, channels: input.channels, recipientCount: recipients, createdById: adminId } });
  return { id: row.id, recipients, emailsQueued: emails, createdAt: row.createdAt };
};

const history = async (q: { page?: string; limit?: string }) => {
  const pagination = getPagination(q);
  const [rows, total] = await Promise.all([
    prisma.broadcast.findMany({ orderBy: { createdAt: "desc" }, skip: pagination.skip, take: pagination.take }),
    prisma.broadcast.count(),
  ]);
  return { items: rows, meta: paginationMeta(pagination, total) };
};

export const broadcastService = { send, history };
