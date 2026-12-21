import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { normalizeRichBody } from "./conversation.service.js";
import { unreadMessages } from "./notification.service.js";
import { publish } from "./realtime.js";

const toTeamMessageDto = (m: {
  id: string;
  conversationId: string;
  senderId: string;
  body: string;
  readAt: Date | null;
  createdAt: Date;
}) => ({
  id: m.id,
  conversationId: m.conversationId,
  senderId: m.senderId,
  body: m.body,
  read: m.readAt !== null,
  readAt: m.readAt,
  createdAt: m.createdAt,
});

const getProviderBusiness = async (providerAccountId: string) => {
  const business = await prisma.businessProfile.findUnique({
    where: { accountId: providerAccountId },
    select: { id: true, accountId: true, businessName: true, logoUrl: true },
  });
  if (!business) throw new AppError("Provider business profile not found", 404);
  return business;
};

const getStaffProfile = async (staffAccountId: string) => {
  const staff = await prisma.staffMember.findUnique({
    where: { accountId: staffAccountId },
    select: {
      id: true,
      accountId: true,
      businessId: true,
      name: true,
      role: true,
      avatarUrl: true,
      business: {
        select: { id: true, accountId: true, businessName: true, logoUrl: true },
      },
    },
  });
  if (!staff) throw new AppError("Staff profile not found", 404);
  return staff;
};

const providerTotalUnread = async (businessId: string) => {
  const agg = await prisma.teamConversation.aggregate({
    where: { businessId },
    _sum: { providerUnread: true },
  });
  return agg._sum.providerUnread ?? 0;
};

const providerList = async (providerAccountId: string) => {
  const business = await getProviderBusiness(providerAccountId);
  const staffRows = await prisma.staffMember.findMany({
    where: { businessId: business.id },
    include: { teamConversation: true },
    orderBy: { name: "asc" },
  });

  const items = staffRows
    .map((s) => ({
      staffMemberId: s.id,
      conversationId: s.teamConversation?.id ?? null,
      accountId: s.accountId,
      name: s.name,
      role: s.role,
      avatarUrl: s.avatarUrl,
      status: s.status,
      invitePending: !s.accountId,
      lastMessage: s.teamConversation?.lastMessageAt
        ? {
            preview: s.teamConversation.lastMessagePreview,
            at: s.teamConversation.lastMessageAt,
            mine: s.teamConversation.lastSenderId === providerAccountId,
          }
        : null,
      unread: s.teamConversation?.providerUnread ?? 0,
    }))
    .sort((a, b) => {
      const ta = a.lastMessage?.at ? new Date(a.lastMessage.at).getTime() : 0;
      const tb = b.lastMessage?.at ? new Date(b.lastMessage.at).getTime() : 0;
      if (tb !== ta) return tb - ta;
      return a.name.localeCompare(b.name);
    });

  const unread = items.reduce((sum, item) => sum + item.unread, 0);
  return { items, meta: { unread, total: items.length } };
};

const providerEnsureThread = async (providerAccountId: string, staffMemberId: string) => {
  const business = await getProviderBusiness(providerAccountId);
  const staff = await prisma.staffMember.findFirst({
    where: { id: staffMemberId, businessId: business.id },
    select: { id: true, accountId: true, name: true, role: true, avatarUrl: true, status: true },
  });
  if (!staff) throw new AppError("Staff member not found", 404);

  const conversation = await prisma.teamConversation.upsert({
    where: { staffMemberId: staff.id },
    create: { businessId: business.id, staffMemberId: staff.id },
    update: {},
  });

  return { business, staff, conversation };
};

const providerMessages = async (
  providerAccountId: string,
  staffMemberId: string,
  q: { before?: Date; limit?: number },
) => {
  const { conversation } = await providerEnsureThread(providerAccountId, staffMemberId);
  const limit = Math.min(q.limit ?? 30, 100);
  const rows = await prisma.teamMessage.findMany({
    where: {
      conversationId: conversation.id,
      ...(q.before ? { createdAt: { lt: q.before } } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  return {
    items: rows.slice(0, limit).reverse().map(toTeamMessageDto),
    meta: { limit, hasMore, conversationId: conversation.id },
  };
};

const providerSend = async (providerAccountId: string, staffMemberId: string, rawBody: string) => {
  const { staff, conversation } = await providerEnsureThread(providerAccountId, staffMemberId);
  const { body, preview } = normalizeRichBody(rawBody);

  const [message, updated] = await prisma.$transaction([
    prisma.teamMessage.create({
      data: { conversationId: conversation.id, senderId: providerAccountId, senderRole: "PROVIDER", body },
    }),
    prisma.teamConversation.update({
      where: { id: conversation.id },
      data: {
        lastMessageAt: new Date(),
        lastMessagePreview: preview,
        lastSenderId: providerAccountId,
        staffUnread: { increment: 1 },
      },
    }),
  ]);

  const dto = { ...toTeamMessageDto(message), staffMemberId: staff.id };
  publish(providerAccountId, "team:message", dto);
  if (staff.accountId) {
    publish(staff.accountId, "team:message", dto);
    publish(staff.accountId, "team:unread", { teamMessages: updated.staffUnread });
    publish(staff.accountId, "unread", { messages: await unreadMessages(staff.accountId) });
  }
  return dto;
};

const providerMarkRead = async (providerAccountId: string, staffMemberId: string) => {
  const { business, staff, conversation } = await providerEnsureThread(providerAccountId, staffMemberId);
  const now = new Date();
  await prisma.$transaction([
    prisma.teamMessage.updateMany({
      where: { conversationId: conversation.id, senderId: { not: providerAccountId }, readAt: null },
      data: { readAt: now },
    }),
    prisma.teamConversation.update({
      where: { id: conversation.id },
      data: { providerUnread: 0 },
    }),
  ]);

  const totalUnread = await providerTotalUnread(business.id);
  publish(providerAccountId, "team:unread", { teamMessages: totalUnread });
  publish(providerAccountId, "unread", { messages: await unreadMessages(providerAccountId) });
  if (staff.accountId) {
    publish(staff.accountId, "team:read", { conversationId: conversation.id, staffMemberId: staff.id, readAt: now });
  }
  return { readAt: now, unread: totalUnread };
};

const staffGetThread = async (staffAccountId: string) => {
  const staff = await getStaffProfile(staffAccountId);
  const conv = await prisma.teamConversation.upsert({
    where: { staffMemberId: staff.id },
    create: { businessId: staff.businessId, staffMemberId: staff.id },
    update: {},
  });

  return {
    conversationId: conv.id,
    staffMemberId: staff.id,
    business: {
      id: staff.business.id,
      accountId: staff.business.accountId,
      name: staff.business.businessName,
      logoUrl: staff.business.logoUrl,
    },
    unread: conv.staffUnread,
    lastMessage: conv.lastMessageAt
      ? {
          preview: conv.lastMessagePreview,
          at: conv.lastMessageAt,
          mine: conv.lastSenderId === staffAccountId,
        }
      : null,
  };
};

const staffMessages = async (staffAccountId: string, q: { before?: Date; limit?: number }) => {
  const thread = await staffGetThread(staffAccountId);
  const limit = Math.min(q.limit ?? 30, 100);
  const rows = await prisma.teamMessage.findMany({
    where: {
      conversationId: thread.conversationId,
      ...(q.before ? { createdAt: { lt: q.before } } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  return {
    items: rows.slice(0, limit).reverse().map(toTeamMessageDto),
    meta: { limit, hasMore, conversationId: thread.conversationId },
  };
};

const staffSend = async (staffAccountId: string, rawBody: string) => {
  const staff = await getStaffProfile(staffAccountId);
  const conv = await prisma.teamConversation.upsert({
    where: { staffMemberId: staff.id },
    create: { businessId: staff.businessId, staffMemberId: staff.id },
    update: {},
  });
  const { body, preview } = normalizeRichBody(rawBody);

  const [message] = await prisma.$transaction([
    prisma.teamMessage.create({
      data: { conversationId: conv.id, senderId: staffAccountId, senderRole: "STAFF", body },
    }),
    prisma.teamConversation.update({
      where: { id: conv.id },
      data: {
        lastMessageAt: new Date(),
        lastMessagePreview: preview,
        lastSenderId: staffAccountId,
        providerUnread: { increment: 1 },
      },
    }),
  ]);

  const totalProviderUnread = await providerTotalUnread(staff.businessId);
  const dto = { ...toTeamMessageDto(message), staffMemberId: staff.id };
  publish(staffAccountId, "team:message", dto);
  publish(staff.business.accountId, "team:message", dto);
  publish(staff.business.accountId, "team:unread", { teamMessages: totalProviderUnread });
  publish(staff.business.accountId, "unread", { messages: await unreadMessages(staff.business.accountId) });
  return dto;
};

const staffMarkRead = async (staffAccountId: string) => {
  const staff = await getStaffProfile(staffAccountId);
  const conv = await prisma.teamConversation.upsert({
    where: { staffMemberId: staff.id },
    create: { businessId: staff.businessId, staffMemberId: staff.id },
    update: {},
  });
  const now = new Date();
  await prisma.$transaction([
    prisma.teamMessage.updateMany({
      where: { conversationId: conv.id, senderId: { not: staffAccountId }, readAt: null },
      data: { readAt: now },
    }),
    prisma.teamConversation.update({
      where: { id: conv.id },
      data: { staffUnread: 0 },
    }),
  ]);

  publish(staffAccountId, "team:unread", { teamMessages: 0 });
  publish(staffAccountId, "unread", { messages: await unreadMessages(staffAccountId) });
  publish(staff.business.accountId, "team:read", {
    conversationId: conv.id,
    staffMemberId: staff.id,
    readAt: now,
  });
  return { readAt: now, unread: 0 };
};

export const teamChatService = {
  providerList,
  providerMessages,
  providerSend,
  providerMarkRead,
  staffGetThread,
  staffMessages,
  staffSend,
  staffMarkRead,
};
