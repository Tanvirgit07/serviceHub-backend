import type { Prisma } from "../../generated/prisma/client.js";
import type { TicketPriority, TicketStatus } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";
import {
  notifyTicketAssigned, notifyTicketCreated, notifyTicketRequesterReply, notifyTicketStaffReply,
} from "./support.notify.js";
import { asAttachments, cleanHtml, hasText, isOverdue, preview, ticketSlaDue, TICKET_CATEGORIES, type Attachment } from "./support.shared.js";

type Requester = { id: string; role: "CUSTOMER" | "PROVIDER" };
const OPEN_STATES: TicketStatus[] = ["OPEN", "IN_REVIEW"];

const include = {
  requester: { select: { id: true, name: true, email: true, role: true, avatarUrl: true } },
  assignee: { select: { id: true, name: true } },
  order: { select: { id: true, number: true } },
  _count: { select: { messages: { where: { isInternal: false } } } },
} satisfies Prisma.TicketInclude;
type Row = Prisma.TicketGetPayload<{ include: typeof include }>;

const firstResponseMins = (t: { createdAt: Date; firstResponseAt: Date | null }) => (t.firstResponseAt ? Math.max(0, Math.round((t.firstResponseAt.getTime() - t.createdAt.getTime()) / 60_000)) : null);

const baseDto = (t: Row) => ({
  id: t.id, number: t.number, subject: t.subject, category: t.category, status: t.status, priority: t.priority,
  order: t.order, messageCount: t._count.messages, createdAt: t.createdAt, updatedAt: t.updatedAt, lastMessageAt: t.lastMessageAt,
  resolvedAt: t.resolvedAt, closedAt: t.closedAt, csat: t.csat,
});
/** what the requester sees: no internal assignee, SLA clock or priority juggling */
const toRequesterDto = (t: Row) => ({ ...baseDto(t), awaitingStaff: t.awaitingStaff });
const toAdminDto = (t: Row, now = Date.now()) => ({
  ...baseDto(t), requester: t.requester, requesterRole: t.requesterRole, assignee: t.assignee, slaDueAt: t.slaDueAt, firstResponseAt: t.firstResponseAt,
  firstResponseMins: firstResponseMins(t), awaitingStaff: t.awaitingStaff, overdue: isOverdue(t.slaDueAt, t.firstResponseAt === null && t.status === "OPEN", now),
});

const toMessageDto = (m: { id: string; authorId: string | null; authorRole: string; authorName: string; body: string; isInternal: boolean; attachments: unknown; createdAt: Date }, admin: boolean) => ({
  id: m.id, authorId: m.authorId, authorRole: m.authorRole, authorName: m.authorRole === "ADMIN" && !admin ? "ServiceHub Support" : m.authorName,
  body: m.body, attachments: asAttachments(m.attachments), createdAt: m.createdAt, ...(admin ? { isInternal: m.isInternal } : {}),
});

/** A ticket by uuid or by its number (TCK-4400). */
const findOwn = async (me: Requester, ref: string) => {
  const t = await prisma.ticket.findFirst({ where: { requesterId: me.id, OR: [{ id: ref }, { number: ref }] }, include });
  if (!t) throw new AppError("Ticket not found", 404);
  return t;
};
const findAny = async (ref: string) => {
  const t = await prisma.ticket.findFirst({ where: { OR: [{ id: ref }, { number: ref }] }, include });
  if (!t) throw new AppError("Ticket not found", 404);
  return t;
};

/* ------------------------------------------------- requester ------------------------------------------------- */
const create = async (me: Requester, input: { category: string; subject: string; message: string; orderId?: string; attachments?: Attachment[] }) => {
  if (!TICKET_CATEGORIES[me.role].includes(input.category)) throw new AppError(`Choose one of: ${TICKET_CATEGORIES[me.role].join(", ")}`, 400);
  const body = cleanHtml(input.message);
  if (!hasText(body, 10)) throw new AppError("Please describe the problem (at least 10 characters)", 400);
  if (input.orderId) {
    const order = await prisma.order.findFirst({ where: { id: input.orderId, ...(me.role === "CUSTOMER" ? { customerId: me.id } : { providerId: me.id }) }, select: { id: true } });
    if (!order) throw new AppError("Order not found", 404);
  }
  const author = await prisma.account.findUniqueOrThrow({ where: { id: me.id }, select: { name: true } });
  const created = await prisma.ticket.create({
    data: {
      requesterId: me.id, requesterRole: me.role, category: input.category, subject: stripHtml(input.subject).trim(), orderId: input.orderId ?? null,
      slaDueAt: await ticketSlaDue("MEDIUM"),
      messages: { create: { authorId: me.id, authorRole: me.role, authorName: author.name, body, attachments: (input.attachments ?? []) as unknown as Prisma.InputJsonValue } },
    },
    include,
  });
  await notifyTicketCreated(created);
  return toRequesterDto(created);
};

const listMine = async (me: Requester, q: { page?: string; limit?: string; status?: TicketStatus; search?: string }) => {
  const pagination = getPagination(q);
  const where: Prisma.TicketWhereInput = { requesterId: me.id, ...(q.status ? { status: q.status } : {}) };
  if (q.search) where.OR = [{ subject: { contains: q.search, mode: "insensitive" } }, { number: { contains: q.search, mode: "insensitive" } }, { category: { contains: q.search, mode: "insensitive" } }];
  const [rows, total, groups] = await Promise.all([
    prisma.ticket.findMany({ where, include, orderBy: [{ lastMessageAt: "desc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.ticket.count({ where }),
    prisma.ticket.groupBy({ by: ["status"], where: { requesterId: me.id }, _count: { _all: true } }),
  ]);
  const counts = Object.fromEntries(["OPEN", "IN_REVIEW", "RESOLVED", "CLOSED"].map((s) => [s, 0])) as Record<string, number>;
  for (const g of groups) counts[g.status] = g._count._all;
  return { items: rows.map(toRequesterDto), meta: { ...paginationMeta(pagination, total), counts } };
};

const getMine = async (me: Requester, ref: string) => {
  const t = await findOwn(me, ref);
  const messages = await prisma.ticketMessage.findMany({ where: { ticketId: t.id, isInternal: false }, orderBy: { createdAt: "asc" }, take: 1000 });
  return { ...toRequesterDto(t), messages: messages.map((m) => toMessageDto(m, false)) };
};

const reply = async (me: Requester, ref: string, input: { body: string; attachments?: Attachment[] }) => {
  const t = await findOwn(me, ref);
  if (t.status === "CLOSED") throw new AppError("This ticket is closed. Please open a new ticket", 409);
  const body = cleanHtml(input.body);
  if (!hasText(body, 1)) throw new AppError("Write a message first", 400);
  const author = await prisma.account.findUniqueOrThrow({ where: { id: me.id }, select: { name: true } });
  await prisma.$transaction([
    prisma.ticketMessage.create({ data: { ticketId: t.id, authorId: me.id, authorRole: me.role, authorName: author.name, body, attachments: (input.attachments ?? []) as unknown as Prisma.InputJsonValue } }),
    // a reply to a resolved ticket reopens it
    prisma.ticket.update({ where: { id: t.id }, data: { lastMessageAt: new Date(), awaitingStaff: true, ...(t.status === "RESOLVED" ? { status: "OPEN", resolvedAt: null } : {}) } }),
  ]);
  await notifyTicketRequesterReply(t);
  return getMine(me, t.id);
};

/** The requester closes their own ticket (optionally rating the help). */
const close = async (me: Requester, ref: string, csat?: number) => {
  const t = await findOwn(me, ref);
  if (t.status === "CLOSED") throw new AppError("This ticket is already closed", 409);
  await prisma.ticket.update({ where: { id: t.id }, data: { status: "CLOSED", closedAt: new Date(), ...(csat ? { csat } : {}), awaitingStaff: false } });
  return getMine(me, t.id);
};

/* --------------------------------------------------- admin --------------------------------------------------- */
export interface AdminTicketQuery {
  page?: string; limit?: string; status?: TicketStatus[]; priority?: TicketPriority[]; category?: string; requesterRole?: "CUSTOMER" | "PROVIDER";
  assignee?: string; search?: string; overdue?: boolean; sort: "newest" | "oldest" | "priority" | "sla";
}
const PRIORITY_ORDER = { URGENT: 0, HIGH: 1, MEDIUM: 2, LOW: 3 } as const;

const list = async (me: { id: string }, q: AdminTicketQuery) => {
  const pagination = getPagination(q);
  const now = new Date();
  const filters: Prisma.TicketWhereInput[] = [];
  if (q.status?.length) filters.push({ status: { in: q.status } });
  if (q.priority?.length) filters.push({ priority: { in: q.priority } });
  if (q.category) filters.push({ category: q.category });
  if (q.requesterRole) filters.push({ requesterRole: q.requesterRole });
  if (q.assignee === "me") filters.push({ assigneeId: me.id });
  else if (q.assignee === "unassigned") filters.push({ assigneeId: null });
  else if (q.assignee) filters.push({ assigneeId: q.assignee });
  if (q.overdue) filters.push({ status: "OPEN", firstResponseAt: null, slaDueAt: { lt: now } });
  if (q.search) {
    const c = { contains: q.search, mode: "insensitive" as const };
    filters.push({ OR: [{ subject: c }, { number: c }, { category: c }, { requester: { name: c } }, { requester: { email: c } }] });
  }
  const where: Prisma.TicketWhereInput = { AND: filters };
  const orderBy: Prisma.TicketOrderByWithRelationInput[] =
    q.sort === "oldest" ? [{ createdAt: "asc" }] : q.sort === "sla" ? [{ slaDueAt: "asc" }] : [{ createdAt: "desc" }];

  let rows: Row[]; let total: number;
  if (q.sort === "priority") {
    // priority is an enum (ordered as declared LOW→URGENT); sort in memory within the filtered set, capped for safety
    const all = await prisma.ticket.findMany({ where, include, orderBy: [{ createdAt: "desc" }], take: 2000 });
    all.sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || b.createdAt.getTime() - a.createdAt.getTime());
    total = all.length; rows = all.slice(pagination.skip, pagination.skip + pagination.take);
  } else {
    [rows, total] = await Promise.all([prisma.ticket.findMany({ where, include, orderBy: [...orderBy, { id: "asc" }], skip: pagination.skip, take: pagination.take }), prisma.ticket.count({ where })]);
  }
  const [byStatus, overdue, unassigned, mine] = await Promise.all([
    prisma.ticket.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.ticket.count({ where: { status: "OPEN", firstResponseAt: null, slaDueAt: { lt: now } } }),
    prisma.ticket.count({ where: { assigneeId: null, status: { in: OPEN_STATES } } }),
    prisma.ticket.count({ where: { assigneeId: me.id, status: { in: OPEN_STATES } } }),
  ]);
  const counts = { all: 0, OPEN: 0, IN_REVIEW: 0, RESOLVED: 0, CLOSED: 0, overdue, unassigned, mine } as Record<string, number>;
  for (const g of byStatus) { counts[g.status] = g._count._all; counts.all += g._count._all; }
  return { items: rows.map((t) => toAdminDto(t, now.getTime())), meta: { ...paginationMeta(pagination, total), counts } };
};

const adminGet = async (ref: string) => {
  const t = await findAny(ref);
  const [messages, order] = await Promise.all([
    prisma.ticketMessage.findMany({ where: { ticketId: t.id }, orderBy: { createdAt: "asc" }, take: 1000 }),
    t.orderId ? prisma.order.findUnique({ where: { id: t.orderId }, select: { id: true, number: true, status: true, total: true, service: { select: { title: true } } } }) : null,
  ]);
  return { ...toAdminDto(t), orderDetails: order ? { id: order.id, number: order.number, status: order.status, total: Number(order.total), service: order.service.title } : null, messages: messages.map((m) => toMessageDto(m, true)) };
};

const assign = async (ref: string, adminId: string | null) => {
  const t = await findAny(ref);
  if (adminId) {
    const a = await prisma.account.findFirst({ where: { id: adminId, role: "ADMIN", status: "ACTIVE", deletedAt: null }, select: { id: true } });
    if (!a) throw new AppError("Choose an active admin account", 400);
  }
  await prisma.ticket.update({ where: { id: t.id }, data: { assigneeId: adminId, ...(adminId && t.status === "OPEN" ? { status: "IN_REVIEW" } : {}) } });
  if (adminId) await notifyTicketAssigned(adminId, t);
  return { before: { assignee: t.assignee?.name ?? null }, after: { assigneeId: adminId }, ticket: await adminGet(t.id), number: t.number };
};

const setStatus = async (ref: string, status: TicketStatus) => {
  const t = await findAny(ref);
  if (t.status === status) throw new AppError(`This ticket is already ${status.toLowerCase().replace("_", " ")}`, 409);
  const now = new Date();
  await prisma.ticket.update({
    where: { id: t.id },
    data: { status, resolvedAt: status === "RESOLVED" ? now : status === "CLOSED" ? t.resolvedAt : null, closedAt: status === "CLOSED" ? now : null, ...(status === "OPEN" ? { awaitingStaff: true } : {}) },
  });
  if (status === "RESOLVED") await notifyTicketStaffReply(t, "RESOLVED");
  return { before: { status: t.status }, after: { status }, ticket: await adminGet(t.id), number: t.number };
};

const setPriority = async (ref: string, priority: TicketPriority) => {
  const t = await findAny(ref);
  if (t.priority === priority) throw new AppError(`Priority is already ${priority.toLowerCase()}`, 409);
  // the SLA clock restarts from creation with the new priority's allowance (never before now for an unanswered ticket)
  const due = t.firstResponseAt ? t.slaDueAt : await ticketSlaDue(priority, t.createdAt);
  await prisma.ticket.update({ where: { id: t.id }, data: { priority, slaDueAt: due } });
  return { before: { priority: t.priority }, after: { priority }, ticket: await adminGet(t.id), number: t.number };
};

/** Public reply (the requester is told) or an internal note (staff only). A first public reply stops the SLA clock and takes the ticket. */
const staffReply = async (admin: { id: string; name: string }, ref: string, input: { body: string; internal?: boolean; status?: "IN_REVIEW" | "RESOLVED"; attachments?: Attachment[] }) => {
  const t = await findAny(ref);
  if (t.status === "CLOSED") throw new AppError("This ticket is closed. Reopen it first", 409);
  const body = cleanHtml(input.body);
  if (!hasText(body, 1)) throw new AppError("Write a message first", 400);
  const now = new Date();
  const internal = input.internal === true;
  await prisma.$transaction(async (tx) => {
    await tx.ticketMessage.create({ data: { ticketId: t.id, authorId: admin.id, authorRole: "ADMIN", authorName: admin.name, body, isInternal: internal, attachments: (input.attachments ?? []) as unknown as Prisma.InputJsonValue } });
    if (internal) return;
    const status: TicketStatus = input.status ?? (t.status === "RESOLVED" ? "RESOLVED" : "IN_REVIEW");
    await tx.ticket.update({
      where: { id: t.id },
      data: {
        status, lastMessageAt: now, awaitingStaff: false, firstResponseAt: t.firstResponseAt ?? now, assigneeId: t.assigneeId ?? admin.id,
        ...(status === "RESOLVED" && t.status !== "RESOLVED" ? { resolvedAt: now } : {}),
      },
    });
  });
  if (!internal) await notifyTicketStaffReply(t, input.status ?? t.status);
  return { ticket: await adminGet(t.id), number: t.number, internal };
};

/** Housekeeping: RESOLVED tickets nobody touched for `days` days close by themselves. */
export const autoCloseResolved = async (days = 7, now = new Date()) =>
  (await prisma.ticket.updateMany({ where: { status: "RESOLVED", resolvedAt: { lt: new Date(now.getTime() - days * 86_400_000) } }, data: { status: "CLOSED", closedAt: now, awaitingStaff: false } })).count;

export const ticketService = { create, listMine, getMine, reply, close, list, adminGet, assign, setStatus, setPriority, staffReply, preview };
