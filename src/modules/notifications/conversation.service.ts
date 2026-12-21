import type { Prisma } from "../../generated/prisma/client.js";
import type { Role } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";
import { notify } from "./notify.js";
import { unreadMessages } from "./notification.service.js";
import { publish } from "./realtime.js";

type Actor = { id: string; role: Role };
const MAX_BODY = 2000;

export const toPlainMessage = (v: string) => stripHtml(v).replace(/[<>]/g, "").trim();

const include = {
  customer: { select: { id: true, name: true, avatarUrl: true } },
  provider: { select: { id: true, name: true, avatarUrl: true, businessProfile: { select: { id: true, businessName: true, logoUrl: true } } } },
} satisfies Prisma.ConversationInclude;
type Row = Prisma.ConversationGetPayload<{ include: typeof include }>;

const toDto = (c: Row, me: Actor) => {
  const mine = me.role === "CUSTOMER";
  const other = mine
    ? { id: c.provider.id, businessId: c.provider.businessProfile?.id ?? null, name: c.provider.businessProfile?.businessName ?? c.provider.name, avatarUrl: c.provider.businessProfile?.logoUrl ?? c.provider.avatarUrl, role: "PROVIDER" as const }
    : { id: c.customer.id, businessId: null, name: c.customer.name, avatarUrl: c.customer.avatarUrl, role: "CUSTOMER" as const };
  return {
    id: c.id, orderId: c.orderId, with: other,
    lastMessage: c.lastMessageAt ? { preview: c.lastMessagePreview, at: c.lastMessageAt, mine: c.lastSenderId === me.id } : null,
    unread: mine ? c.customerUnread : c.providerUnread, createdAt: c.createdAt,
  };
};

const participantOf = async (conversationId: string, me: Actor) => {
  const c = await prisma.conversation.findFirst({ where: { id: conversationId, OR: [{ customerId: me.id }, { providerId: me.id }] }, include });
  // 404 (not 403) for somebody else's thread: its existence is not revealed
  if (!c || (me.role === "CUSTOMER" ? c.customerId !== me.id : c.providerId !== me.id)) throw new AppError("Conversation not found", 404);
  return c;
};

const list = async (me: Actor, q: { page?: string; limit?: string }) => {
  const pagination = getPagination(q);
  const where: Prisma.ConversationWhereInput = me.role === "CUSTOMER" ? { customerId: me.id } : { providerId: me.id };
  const [rows, total, unread] = await Promise.all([
    prisma.conversation.findMany({ where, include, orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }], skip: pagination.skip, take: pagination.take }),
    prisma.conversation.count({ where }),
    unreadMessages(me.id),
  ]);
  return { items: rows.map((c) => toDto(c, me)), meta: { ...paginationMeta(pagination, total), unread } };
};

const get = async (me: Actor, id: string) => toDto(await participantOf(id, me), me);

const isUnique = (e: unknown) => (e as { code?: string }).code === "P2002";

/** Resolve whatever id the client has for the provider (account id or business id). */
const resolveProvider = async (id: string) => {
  const p = await prisma.account.findFirst({
    where: { role: "PROVIDER", status: "ACTIVE", deletedAt: null, OR: [{ id }, { businessProfile: { is: { id } } }] },
    select: { id: true, businessProfile: { select: { status: true } } },
  });
  return p;
};

const start = async (me: Actor, input: { participantId: string; orderId?: string; message?: string }) => {
  let customerId: string; let providerId: string;
  if (me.role === "CUSTOMER") {
    const provider = await resolveProvider(input.participantId);
    if (!provider || provider.businessProfile?.status !== "VERIFIED") throw new AppError("This provider is not available for messages", 404);
    customerId = me.id; providerId = provider.id;
  } else {
    const customer = await prisma.account.findFirst({ where: { id: input.participantId, role: "CUSTOMER", status: "ACTIVE", deletedAt: null }, select: { id: true } });
    // a provider can only write to customers they have an order with — no cold messages
    const shared = customer ? await prisma.order.count({ where: { customerId: customer.id, providerId: me.id } }) : 0;
    if (!customer || shared === 0) throw new AppError("You can only message customers who have booked with you", 404);
    customerId = customer.id; providerId = me.id;
  }
  if (input.orderId) {
    const order = await prisma.order.count({ where: { id: input.orderId, customerId, providerId } });
    if (!order) throw new AppError("That order does not belong to this conversation", 404);
  }
  let conversation = await prisma.conversation.findUnique({ where: { customerId_providerId: { customerId, providerId } }, include });
  if (!conversation) {
    try { conversation = await prisma.conversation.create({ data: { customerId, providerId, orderId: input.orderId ?? null }, include }); }
    catch (e) {
      if (!isUnique(e)) throw e;
      conversation = await prisma.conversation.findUniqueOrThrow({ where: { customerId_providerId: { customerId, providerId } }, include });
    }
  }
  if (input.message) await send(me, conversation.id, input.message);
  return toDto(await participantOf(conversation.id, me), me);
};

const toMessageDto = (m: { id: string; conversationId: string; senderId: string; body: string; readAt: Date | null; createdAt: Date }) => ({
  id: m.id, conversationId: m.conversationId, senderId: m.senderId, body: m.body, read: m.readAt !== null, readAt: m.readAt, createdAt: m.createdAt,
});

/** Oldest → newest. `before` (ISO date of the oldest message already shown) loads the page before it. */
const messages = async (me: Actor, id: string, q: { before?: Date; limit?: number }) => {
  await participantOf(id, me);
  const limit = Math.min(q.limit ?? 30, 100);
  const rows = await prisma.message.findMany({
    where: { conversationId: id, ...(q.before ? { createdAt: { lt: q.before } } : {}) }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit + 1,
  });
  const hasMore = rows.length > limit;
  return { items: rows.slice(0, limit).reverse().map(toMessageDto), meta: { limit, hasMore } };
};

const RICH_PREFIX = "__RICH__:";

export const normalizeRichBody = (rawBody: string): { body: string; preview: string } => {
  if (rawBody.startsWith(RICH_PREFIX)) {
    try {
      const parsed = JSON.parse(rawBody.slice(RICH_PREFIX.length)) as {
        text?: string;
        attachment?: { url?: string; name?: string; mimeType?: string; size?: number; kind?: "image" | "file" | "voice"; durationMs?: number };
      };
      const cleanText = parsed.text ? toPlainMessage(String(parsed.text)) : "";
      const att = parsed.attachment;
      if (att && typeof att.url === "string" && /^https?:\/\//i.test(att.url)) {
        const kind = att.kind === "image" || att.kind === "voice" ? att.kind : "file";
        const name = toPlainMessage(String(att.name || "Attachment")).slice(0, 120) || "Attachment";
        const safePayload = JSON.stringify({
          ...(cleanText ? { text: cleanText.slice(0, 1000) } : {}),
          attachment: {
            url: att.url.slice(0, 500),
            name,
            mimeType: typeof att.mimeType === "string" ? att.mimeType.slice(0, 80) : "application/octet-stream",
            size: typeof att.size === "number" ? Math.max(0, Math.round(att.size)) : 0,
            kind,
            ...(typeof att.durationMs === "number" ? { durationMs: Math.max(0, Math.round(att.durationMs)) } : {}),
          },
        });
        const body = `${RICH_PREFIX}${safePayload}`;
        if (body.length > MAX_BODY) throw new AppError(`Messages can be at most ${MAX_BODY} characters`, 400);
        const preview = cleanText
          ? cleanText.slice(0, 140)
          : kind === "image"
            ? "📷 Photo"
            : kind === "voice"
              ? "🎤 Voice message"
              : `📎 ${name}`;
        return { body, preview };
      }
    } catch (e) {
      if (e instanceof AppError) throw e;
    }
  }
  const body = toPlainMessage(rawBody);
  if (!body) throw new AppError("Write a message first", 400);
  if (body.length > MAX_BODY) throw new AppError(`Messages can be at most ${MAX_BODY} characters`, 400);
  return { body, preview: body.slice(0, 140) };
};

const send = async (me: Actor, id: string, rawBody: string) => {
  const { body, preview } = normalizeRichBody(rawBody);
  const c = await participantOf(id, me);
  const mine = me.role === "CUSTOMER";
  const recipientId = mine ? c.providerId : c.customerId;
  const recipient = await prisma.account.findUnique({ where: { id: recipientId }, select: { status: true, deletedAt: true } });
  if (!recipient || recipient.deletedAt || recipient.status !== "ACTIVE") throw new AppError("This person can no longer receive messages", 409);

  const recipientUnread = mine ? c.providerUnread : c.customerUnread;
  const message = await prisma.$transaction(async (tx) => {
    const m = await tx.message.create({ data: { conversationId: id, senderId: me.id, body } });
    await tx.conversation.update({
      where: { id },
      data: { lastMessageAt: m.createdAt, lastMessagePreview: preview.slice(0, 140), lastSenderId: me.id, ...(mine ? { providerUnread: { increment: 1 } } : { customerUnread: { increment: 1 } }) },
    });
    return m;
  });

  const dto = toMessageDto(message);
  publish(recipientId, "message", dto);
  publish(me.id, "message", dto); // the sender's other tabs
  publish(recipientId, "unread", { messages: await unreadMessages(recipientId) });
  // one bell entry per "burst": a new notification only when the recipient had nothing unread in this thread
  if (recipientUnread === 0) {
    const senderName = mine ? c.customer.name : c.provider.businessProfile?.businessName ?? c.provider.name;
    await notify({
      userId: recipientId, type: "MESSAGE", event: "message.received", title: `New message from ${senderName}`, body: preview.slice(0, 140),
      href: mine ? `/provider/p_messages?c=${id}` : `/account/messages?c=${id}`,
    });
  }
  return dto;
};

const markRead = async (me: Actor, id: string) => {
  const c = await participantOf(id, me);
  const mine = me.role === "CUSTOMER";
  const now = new Date();
  await prisma.$transaction([
    prisma.message.updateMany({ where: { conversationId: id, senderId: { not: me.id }, readAt: null }, data: { readAt: now } }),
    prisma.conversation.update({ where: { id }, data: mine ? { customerUnread: 0 } : { providerUnread: 0 } }),
  ]);
  publish(mine ? c.providerId : c.customerId, "read", { conversationId: id, at: now });
  const unread = await unreadMessages(me.id);
  publish(me.id, "unread", { messages: unread });
  return { unread };
};

export const conversationService = { list, get, start, messages, send, markRead };
