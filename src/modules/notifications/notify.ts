import type { NotificationType, Role } from "../../generated/prisma/enums.js";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import { logger } from "../../utils/logger.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";
import { can, SUPER_ADMIN_KEY, type ModuleName } from "../admin_roles/permissions.js";
import { DEFAULT_PREFERENCES } from "../me/me.service.js";
import { enqueueEmail } from "./outbox.js";
import { publish } from "./realtime.js";

export interface NotifyInput {
  userId: string;
  type: NotificationType;
  title: string;
  body?: string;
  /** path inside the app the user's role lives in, e.g. `/account/my-orders/<id>` */
  href?: string | null;
  /** machine key, e.g. `order.confirmed` */
  event?: string;
  /** also send an e-mail (only if the user wants e-mail and that category) */
  email?: boolean;
}

type Prefs = typeof DEFAULT_PREFERENCES.notifications;
/** Which preference switch silences which type. SYSTEM (security, announcements) and REVIEW have no switch: they are always delivered in-app. */
const PREF_FOR: Partial<Record<NotificationType, keyof Prefs>> = { BOOKING: "booking", PAYMENT: "payment", REFUND: "payment", MESSAGE: "messages" };

const appBase = (role: Role) => (role === "ADMIN" ? env.adminUrl : env.appUrl);
const clean = (v: string, max: number) => stripHtml(v).replace(/[<>]/g, "").trim().slice(0, max);

export const toNotificationDto = (n: { id: string; type: NotificationType; title: string; body: string; href: string | null; event: string; readAt: Date | null; createdAt: Date }) => ({
  id: n.id, type: n.type, title: n.title, body: n.body, href: n.href, event: n.event, read: n.readAt !== null, readAt: n.readAt, createdAt: n.createdAt,
});

export const unreadCount = (userId: string) => prisma.notification.count({ where: { userId, readAt: null } });

/**
 * Creates the in-app notification (and queues e-mail) for ONE user. Call it AFTER the thing it reports has committed.
 * It never throws: a failed notification must not undo or break the order / payment / review that triggered it.
 */
export const notify = async (input: NotifyInput): Promise<void> => {
  try {
    const account = await prisma.account.findUnique({
      where: { id: input.userId },
      select: { id: true, role: true, email: true, phone: true, status: true, deletedAt: true, preferences: { select: { notifications: true } } },
    });
    if (!account || account.deletedAt || account.status !== "ACTIVE") return;
    const prefs: Prefs = { ...DEFAULT_PREFERENCES.notifications, ...((account.preferences?.notifications as Partial<Prefs> | null) ?? {}) };
    const switchKey = PREF_FOR[input.type];
    const categoryOn = switchKey ? prefs[switchKey] !== false : true;

    const title = clean(input.title, 140);
    const body = clean(input.body ?? "", 500);
    const link = input.href ?? null;

    if (categoryOn) {
      const row = await prisma.notification.create({ data: { userId: account.id, type: input.type, title, body, href: link, event: input.event ?? "" } });
      publish(account.id, "notification", toNotificationDto(row));
      publish(account.id, "unread", { notifications: await unreadCount(account.id) });
    }

    const url = link ? `${appBase(account.role)}${link}` : appBase(account.role);
    if (input.email && categoryOn && prefs.email !== false && account.email) {
      await enqueueEmail({ userId: account.id, to: account.email, subject: title, body: `${body ? `${body}\n\n` : ""}${link ? `Open: ${url}\n\n` : ""}— ServiceHub\nYou can change which e-mails you get in Settings → Notifications.` });
    }
  } catch (e) {
    logger.warn("notify failed", { userId: input.userId, event: input.event, error: e instanceof Error ? e.message : "unknown" });
  }
};

export const notifyMany = async (userIds: string[], input: Omit<NotifyInput, "userId">) => {
  for (const userId of new Set(userIds)) await notify({ ...input, userId });
};

/** Active admins who can see `module` (the super admin always can). */
export const adminIdsFor = async (module: ModuleName): Promise<string[]> => {
  const admins = await prisma.account.findMany({ where: { role: "ADMIN", status: "ACTIVE", deletedAt: null }, select: { id: true, adminRole: { select: { key: true, permissions: true } } } });
  return admins.filter((a) => a.adminRole?.key === SUPER_ADMIN_KEY || can(a.adminRole?.permissions, module, "view")).map((a) => a.id);
};

export const notifyAdmins = async (module: ModuleName, input: Omit<NotifyInput, "userId">) => {
  try { await notifyMany(await adminIdsFor(module), input); } catch (e) { logger.warn("notifyAdmins failed", { module, error: e instanceof Error ? e.message : "unknown" }); }
};
