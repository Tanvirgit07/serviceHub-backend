import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { toNotificationDto, unreadCount } from "./notify.js";
import { publish } from "./realtime.js";

export const unreadMessages = async (userId: string): Promise<number> => {
  const [asCustomer, asProvider, asTeamProvider, asTeamStaff] = await Promise.all([
    prisma.conversation.aggregate({ where: { customerId: userId }, _sum: { customerUnread: true } }),
    prisma.conversation.aggregate({ where: { providerId: userId }, _sum: { providerUnread: true } }),
    prisma.teamConversation.aggregate({ where: { business: { accountId: userId } }, _sum: { providerUnread: true } }),
    prisma.teamConversation.aggregate({ where: { staffMember: { accountId: userId } }, _sum: { staffUnread: true } }),
  ]);
  return (
    (asCustomer._sum.customerUnread ?? 0) +
    (asProvider._sum.providerUnread ?? 0) +
    (asTeamProvider._sum.providerUnread ?? 0) +
    (asTeamStaff._sum.staffUnread ?? 0)
  );
};

const unreadSummary = async (userId: string) => ({ notifications: await unreadCount(userId), messages: await unreadMessages(userId) });

const list = async (userId: string, q: { page?: string; limit?: string; type?: string; unread?: boolean }) => {
  const pagination = getPagination(q);
  const where: Prisma.NotificationWhereInput = { userId, ...(q.type ? { type: q.type as never } : {}), ...(q.unread ? { readAt: null } : {}) };
  const [rows, total, unread] = await Promise.all([
    prisma.notification.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.notification.count({ where }),
    unreadCount(userId),
  ]);
  return { items: rows.map(toNotificationDto), meta: { ...paginationMeta(pagination, total), unread } };
};

const markRead = async (userId: string, id: string) => {
  const row = await prisma.notification.findFirst({ where: { id, userId }, select: { id: true } });
  if (!row) throw new AppError("Notification not found", 404);
  await prisma.notification.updateMany({ where: { id, userId, readAt: null }, data: { readAt: new Date() } });
  const unread = await unreadCount(userId);
  publish(userId, "unread", { notifications: unread });
  return { unread };
};

const markAllRead = async (userId: string) => {
  const r = await prisma.notification.updateMany({ where: { userId, readAt: null }, data: { readAt: new Date() } });
  publish(userId, "unread", { notifications: 0 });
  return { updated: r.count, unread: 0 };
};

const remove = async (userId: string, id: string) => {
  const r = await prisma.notification.deleteMany({ where: { id, userId } });
  if (r.count !== 1) throw new AppError("Notification not found", 404);
  publish(userId, "unread", { notifications: await unreadCount(userId) });
};

export const notificationService = { list, markRead, markAllRead, remove, unreadSummary };
