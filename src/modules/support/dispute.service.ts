import type { Prisma } from "../../generated/prisma/client.js";
import type { DisputeResolution, DisputeStatus, Role, TicketPriority } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";
import { assertUploadConfigured } from "../../utils/cloudinaryGuard.js";
import { getSetting } from "../platform/platform.service.js";
import { refundService } from "../payments/refund.service.js";
import { refundableCents } from "../payments/settle.js";
import { fromCents, toCents } from "../payments/money.js";
import { notifyDisputeAdmins, notifyDisputeOpened, notifyDisputeParty, notifyDisputeResolved } from "./support.notify.js";
import { publish, publishToRole } from "../notifications/realtime.js";
import { cleanHtml, DISPUTE_PRIORITY, DISPUTE_REASON_LABEL, disputeSlaDue, hasText, isOverdue, preview } from "./support.shared.js";

type Party = { id: string; role: "CUSTOMER" | "PROVIDER" };
const OPEN_STATES: DisputeStatus[] = ["OPEN", "UNDER_REVIEW", "ESCALATED"];
const MAX_EVIDENCE = 10;
const num = (v: unknown) => Number(v);

const include = {
  order: { select: { id: true, number: true, status: true, total: true, paymentStatus: true, scheduledAt: true, service: { select: { id: true, title: true } } } },
  customer: { select: { id: true, name: true, email: true, avatarUrl: true } },
  provider: { select: { id: true, name: true, email: true, avatarUrl: true, businessProfile: { select: { businessName: true } } } },
  assignee: { select: { id: true, name: true } },
} satisfies Prisma.DisputeInclude;
type Row = Prisma.DisputeGetPayload<{ include: typeof include }>;

const providerName = (d: Row) => d.provider.businessProfile?.businessName ?? d.provider.name;
const baseDto = (d: Row) => ({
  id: d.id, number: d.number, status: d.status, reason: d.reason, reasonLabel: DISPUTE_REASON_LABEL[d.reason], description: d.description, amount: num(d.amount),
  raisedByRole: d.raisedByRole, order: { id: d.order.id, number: d.order.number, status: d.order.status, total: num(d.order.total), service: d.order.service.title },
  customer: { id: d.customer.id, name: d.customer.name }, provider: { id: d.provider.id, name: providerName(d) },
  resolution: d.resolution, resolutionAmount: d.resolutionAmount === null ? null : num(d.resolutionAmount), resolutionNote: d.resolutionNote, resolvedAt: d.resolvedAt,
  createdAt: d.createdAt, updatedAt: d.updatedAt,
});
const toPartyDto = (d: Row) => baseDto(d);
const toAdminDto = (d: Row, now = Date.now()) => ({
  ...baseDto(d), priority: d.priority, assignee: d.assignee, slaDueAt: d.slaDueAt, overdue: isOverdue(d.slaDueAt, OPEN_STATES.includes(d.status), now), refundId: d.refundId,
  customer: { id: d.customer.id, name: d.customer.name, email: d.customer.email }, provider: { id: d.provider.id, name: providerName(d), email: d.provider.email },
  orderPaymentStatus: d.order.paymentStatus,
});

const messageDto = (m: { id: string; authorId: string | null; authorRole: Role; authorName: string; body: string; toRole: Role | null; isInternal: boolean; createdAt: Date }, admin: boolean) => ({
  id: m.id, authorId: m.authorId, authorRole: m.authorRole, authorName: m.authorRole === "ADMIN" && !admin ? "ServiceHub Support" : m.authorName, body: m.body, createdAt: m.createdAt,
  ...(admin ? { toRole: m.toRole, isInternal: m.isInternal } : {}),
});
const evidenceDto = (e: { id: string; uploaderRole: Role; url: string; fileName: string; mimeType: string | null; size: number; createdAt: Date }) => ({ id: e.id, uploaderRole: e.uploaderRole, url: e.url, fileName: e.fileName, mimeType: e.mimeType, size: e.size, createdAt: e.createdAt });

const event = (tx: Prisma.TransactionClient | typeof prisma, disputeId: string, type: string, label: string, actorName: string) => tx.disputeEvent.create({ data: { disputeId, type, label, actorName } });
const nameOf = async (id: string) => (await prisma.account.findUnique({ where: { id }, select: { name: true } }))?.name ?? "ServiceHub";

const findForParty = async (me: Party, ref: string) => {
  const d = await prisma.dispute.findFirst({ where: { OR: [{ id: ref }, { number: ref }], ...(me.role === "CUSTOMER" ? { customerId: me.id } : { providerId: me.id }) }, include });
  if (!d) throw new AppError("Dispute not found", 404);
  return d;
};
const findAny = async (ref: string) => {
  const d = await prisma.dispute.findFirst({ where: { OR: [{ id: ref }, { number: ref }] }, include });
  if (!d) throw new AppError("Dispute not found", 404);
  return d;
};

/* -------------------------------------------------- the parties -------------------------------------------------- */
/** Statuses an order must have reached before anything can go wrong with it. */
const DISPUTABLE = ["CONFIRMED", "IN_PROGRESS", "COMPLETED", "CANCELLED", "NO_SHOW"] as const;

const open = async (me: Party, orderId: string, input: { reason: keyof typeof DISPUTE_REASON_LABEL; description: string }) => {
  const order = await prisma.order.findFirst({
    where: { id: orderId, ...(me.role === "CUSTOMER" ? { customerId: me.id } : { providerId: me.id }) },
    select: { id: true, number: true, status: true, customerId: true, providerId: true, total: true, scheduledAt: true, endsAt: true, completedAt: true, updatedAt: true, dispute: { select: { id: true } } },
  });
  if (!order) throw new AppError("Order not found", 404);
  if (!(DISPUTABLE as readonly string[]).includes(order.status)) throw new AppError("A dispute can only be opened after the booking has been confirmed", 409);
  // a confirmed booking can only be disputed once its time has come (e.g. nobody showed up)
  if (order.status === "CONFIRMED" && (!order.scheduledAt || order.scheduledAt.getTime() > Date.now())) throw new AppError("This booking has not started yet", 409);
  if (order.dispute) throw new AppError("A dispute is already open for this order", 409);
  const { disputeWindowDays } = await getSetting("support");
  const ended = order.completedAt ?? order.endsAt ?? order.updatedAt;
  if (Date.now() - ended.getTime() > disputeWindowDays * 86_400_000) throw new AppError(`Disputes must be opened within ${disputeWindowDays} days of the booking`, 409);
  const description = cleanHtml(input.description);
  if (!hasText(description, 15)) throw new AppError("Please describe what went wrong (at least 15 characters)", 400);

  const actor = await nameOf(me.id);
  let created;
  try {
    created = await prisma.$transaction(async (tx) => {
      const d = await tx.dispute.create({
        data: {
          orderId: order.id, customerId: order.customerId, providerId: order.providerId, raisedById: me.id, raisedByRole: me.role, reason: input.reason, description,
          priority: DISPUTE_PRIORITY[input.reason] as TicketPriority, amount: order.total, slaDueAt: await disputeSlaDue(),
          messages: { create: { authorId: me.id, authorRole: me.role, authorName: actor, body: description } },
        },
      });
      await event(tx, d.id, "opened", `Dispute opened by the ${me.role.toLowerCase()}`, actor);
      return d;
    });
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") throw new AppError("A dispute is already open for this order", 409);
    throw e;
  }
  await notifyDisputeOpened(created, order.number);
  publish(created.customerId, "dispute:updated", { disputeId: created.id });
  publish(created.providerId, "dispute:updated", { disputeId: created.id });
  publishToRole("ADMIN", "dispute:updated", { disputeId: created.id });
  return getForParty(me, created.id);
};

const listMine = async (me: Party, q: { page?: string; limit?: string; status?: DisputeStatus }) => {
  const pagination = getPagination(q);
  const where: Prisma.DisputeWhereInput = { ...(me.role === "CUSTOMER" ? { customerId: me.id } : { providerId: me.id }), ...(q.status ? { status: q.status } : {}) };
  const [rows, total] = await Promise.all([
    prisma.dispute.findMany({ where, include, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.dispute.count({ where }),
  ]);
  return { items: rows.map(toPartyDto), meta: paginationMeta(pagination, total) };
};

/** Both sides share one thread; an admin message is visible to the side it is addressed to (or to both); internal notes never. */
const visibleTo = (viewer: Role) => ({ isInternal: false, OR: [{ authorRole: { not: "ADMIN" as const } }, { toRole: null }, { toRole: viewer }] });

const getForParty = async (me: Party, ref: string) => {
  const d = await findForParty(me, ref);
  const [messages, evidence, events] = await Promise.all([
    prisma.disputeMessage.findMany({ where: { disputeId: d.id, ...visibleTo(me.role) }, orderBy: { createdAt: "asc" }, take: 1000 }),
    prisma.disputeEvidence.findMany({ where: { disputeId: d.id }, orderBy: { createdAt: "asc" } }),
    prisma.disputeEvent.findMany({ where: { disputeId: d.id }, orderBy: { createdAt: "asc" } }),
  ]);
  return { ...toPartyDto(d), messages: messages.map((m) => messageDto(m, false)), evidence: evidence.map(evidenceDto), timeline: events.map((e) => ({ id: e.id, label: e.label, createdAt: e.createdAt })) };
};

const partyMessage = async (me: Party, ref: string, rawBody: string) => {
  const d = await findForParty(me, ref);
  if (d.status === "RESOLVED") throw new AppError("This dispute is resolved. Contact support if you need it reopened", 409);
  const body = cleanHtml(rawBody);
  if (!hasText(body, 1)) throw new AppError("Write a message first", 400);
  const actor = await nameOf(me.id);
  await prisma.disputeMessage.create({ data: { disputeId: d.id, authorId: me.id, authorRole: me.role, authorName: actor, body } });
  await notifyDisputeParty(d, me.role, null, "New message in your dispute");
  await notifyDisputeAdmins(d, `${me.role === "CUSTOMER" ? "Customer" : "Provider"} added a message`);
  publish(d.customerId, "dispute:updated", { disputeId: d.id });
  publish(d.providerId, "dispute:updated", { disputeId: d.id });
  publishToRole("ADMIN", "dispute:updated", { disputeId: d.id });
  return getForParty(me, d.id);
};

const addEvidence = async (me: Party, ref: string, file: Express.Multer.File | undefined) => {
  const d = await findForParty(me, ref);
  if (d.status === "RESOLVED") throw new AppError("This dispute is resolved", 409);
  if (!file) throw new AppError("Choose a file to upload (PDF, JPG, PNG or WEBP)", 400);
  if ((await prisma.disputeEvidence.count({ where: { disputeId: d.id } })) >= MAX_EVIDENCE) throw new AppError(`At most ${MAX_EVIDENCE} files can be attached to a dispute`, 409);
  assertUploadConfigured();
  const { uploadDocument } = await import("../../utils/documentUpload.js");
  const up = await uploadDocument(file, "servicehub/disputes");
  return recordEvidence(me, d.id, { url: up.url, publicId: up.publicId, bytes: up.bytes, fileName: up.originalName || file.originalname, mimeType: file.mimetype });
};

/** The database half of an upload (separate from Cloudinary so it can be tested without credentials). */
export const recordEvidence = async (me: Party, disputeId: string, f: { url: string; publicId: string; bytes: number; fileName: string; mimeType?: string }) => {
  const actor = await nameOf(me.id);
  const row = await prisma.disputeEvidence.create({ data: { disputeId, uploaderId: me.id, uploaderRole: me.role, url: f.url, publicId: f.publicId, fileName: f.fileName.slice(0, 150), mimeType: f.mimeType, size: f.bytes } });
  await event(prisma, disputeId, "evidence", `${me.role === "CUSTOMER" ? "Customer" : "Provider"} added evidence: ${f.fileName.slice(0, 60)}`, actor);
  return evidenceDto(row);
};

/* ------------------------------------------------------ admin ------------------------------------------------------ */
export interface AdminDisputeQuery {
  page?: string; limit?: string; status?: DisputeStatus[]; priority?: TicketPriority[]; reason?: keyof typeof DISPUTE_REASON_LABEL;
  assignee?: string; search?: string; overdue?: boolean; sort: "newest" | "oldest" | "sla" | "amount";
}

const list = async (me: { id: string }, q: AdminDisputeQuery) => {
  const pagination = getPagination(q);
  const now = new Date();
  const filters: Prisma.DisputeWhereInput[] = [];
  if (q.status?.length) filters.push({ status: { in: q.status } });
  if (q.priority?.length) filters.push({ priority: { in: q.priority } });
  if (q.reason) filters.push({ reason: q.reason });
  if (q.assignee === "me") filters.push({ assigneeId: me.id });
  else if (q.assignee === "unassigned") filters.push({ assigneeId: null });
  else if (q.assignee) filters.push({ assigneeId: q.assignee });
  if (q.overdue) filters.push({ status: { in: OPEN_STATES }, slaDueAt: { lt: now } });
  if (q.search) {
    const c = { contains: q.search, mode: "insensitive" as const };
    filters.push({ OR: [{ number: c }, { order: { number: c } }, { customer: { name: c } }, { provider: { name: c } }, { provider: { businessProfile: { businessName: c } } }] });
  }
  const where: Prisma.DisputeWhereInput = { AND: filters };
  const orderBy: Prisma.DisputeOrderByWithRelationInput[] = q.sort === "oldest" ? [{ createdAt: "asc" }] : q.sort === "sla" ? [{ slaDueAt: "asc" }] : q.sort === "amount" ? [{ amount: "desc" }] : [{ createdAt: "desc" }];
  const [rows, total, byStatus, overdue, unassigned] = await Promise.all([
    prisma.dispute.findMany({ where, include, orderBy: [...orderBy, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.dispute.count({ where }),
    prisma.dispute.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.dispute.count({ where: { status: { in: OPEN_STATES }, slaDueAt: { lt: now } } }),
    prisma.dispute.count({ where: { assigneeId: null, status: { in: OPEN_STATES } } }),
  ]);
  const counts = { all: 0, OPEN: 0, UNDER_REVIEW: 0, ESCALATED: 0, RESOLVED: 0, overdue, unassigned } as Record<string, number>;
  for (const g of byStatus) { counts[g.status] = g._count._all; counts.all += g._count._all; }
  return { items: rows.map((d) => toAdminDto(d, now.getTime())), meta: { ...paginationMeta(pagination, total), counts } };
};

const adminGet = async (ref: string) => {
  const d = await findAny(ref);
  const [messages, evidence, events, refund] = await Promise.all([
    prisma.disputeMessage.findMany({ where: { disputeId: d.id }, orderBy: { createdAt: "asc" }, take: 1000 }),
    prisma.disputeEvidence.findMany({ where: { disputeId: d.id }, orderBy: { createdAt: "asc" } }),
    prisma.disputeEvent.findMany({ where: { disputeId: d.id }, orderBy: { createdAt: "asc" } }),
    d.refundId ? prisma.refund.findUnique({ where: { id: d.refundId }, select: { id: true, number: true, status: true, amount: true } }) : null,
  ]);
  return {
    ...toAdminDto(d), messages: messages.map((m) => messageDto(m, true)), evidence: evidence.map(evidenceDto), timeline: events.map((e) => ({ id: e.id, label: e.label, actorName: e.actorName, createdAt: e.createdAt })),
    refund: refund ? { id: refund.id, number: refund.number, status: refund.status, amount: num(refund.amount) } : null,
  };
};

const assign = async (admin: { id: string; name: string }, ref: string, assigneeId: string | null) => {
  const d = await findAny(ref);
  if (d.status === "RESOLVED") throw new AppError("This dispute is resolved", 409);
  let assigneeName = "nobody";
  if (assigneeId) {
    const a = await prisma.account.findFirst({ where: { id: assigneeId, role: "ADMIN", status: "ACTIVE", deletedAt: null }, select: { name: true } });
    if (!a) throw new AppError("Choose an active admin account", 400);
    assigneeName = a.name;
  }
  await prisma.$transaction(async (tx) => {
    await tx.dispute.update({ where: { id: d.id }, data: { assigneeId, ...(assigneeId && d.status === "OPEN" ? { status: "UNDER_REVIEW" } : {}) } });
    await event(tx, d.id, "assigned", assigneeId ? `Assigned to ${assigneeName} for review` : "Unassigned", admin.name);
  });
  return { number: d.number, before: { assignee: d.assignee?.name ?? null, status: d.status }, after: { assigneeId }, dispute: await adminGet(d.id) };
};

const setPriority = async (ref: string, priority: TicketPriority) => {
  const d = await findAny(ref);
  if (d.status === "RESOLVED") throw new AppError("This dispute is resolved", 409);
  if (d.priority === priority) throw new AppError(`Priority is already ${priority.toLowerCase()}`, 409);
  await prisma.dispute.update({ where: { id: d.id }, data: { priority } });
  return { number: d.number, before: { priority: d.priority }, after: { priority }, dispute: await adminGet(d.id) };
};

/** An admin message to one side, to both, or an internal note. The first public message takes the dispute under review. */
const adminMessage = async (admin: { id: string; name: string }, ref: string, input: { body: string; to?: "CUSTOMER" | "PROVIDER"; internal?: boolean }) => {
  const d = await findAny(ref);
  if (d.status === "RESOLVED") throw new AppError("This dispute is resolved", 409);
  const body = cleanHtml(input.body);
  if (!hasText(body, 1)) throw new AppError("Write a message first", 400);
  const internal = input.internal === true;
  await prisma.$transaction(async (tx) => {
    await tx.disputeMessage.create({ data: { disputeId: d.id, authorId: admin.id, authorRole: "ADMIN", authorName: admin.name, body, toRole: input.to ?? null, isInternal: internal } });
    if (!internal && d.status === "OPEN") await tx.dispute.update({ where: { id: d.id }, data: { status: "UNDER_REVIEW", assigneeId: d.assigneeId ?? admin.id } });
  });
  if (!internal) {
    await notifyDisputeParty(d, "ADMIN", input.to ?? null, "Support replied in your dispute");
    if (!input.to || input.to === "CUSTOMER") publish(d.customerId, "dispute:updated", { disputeId: d.id });
    if (!input.to || input.to === "PROVIDER") publish(d.providerId, "dispute:updated", { disputeId: d.id });
  }
  publishToRole("ADMIN", "dispute:updated", { disputeId: d.id });
  return { number: d.number, internal, dispute: await adminGet(d.id) };
};

const escalate = async (admin: { id: string; name: string }, ref: string, note: string) => {
  const d = await findAny(ref);
  if (d.status === "RESOLVED") throw new AppError("This dispute is resolved", 409);
  if (d.status === "ESCALATED") throw new AppError("This dispute is already escalated", 409);
  await prisma.$transaction(async (tx) => {
    const moved = await tx.dispute.updateMany({ where: { id: d.id, status: d.status }, data: { status: "ESCALATED", priority: d.priority === "URGENT" ? "URGENT" : "HIGH" } });
    if (moved.count !== 1) throw new AppError("This dispute was just changed by someone else. Reload and try again.", 409);
    await tx.disputeMessage.create({ data: { disputeId: d.id, authorId: admin.id, authorRole: "ADMIN", authorName: admin.name, body: cleanHtml(`<p>Escalated: ${stripHtml(note)}</p>`), isInternal: true } });
    await event(tx, d.id, "escalated", "Escalated to senior review", admin.name);
  });
  return { number: d.number, before: { status: d.status }, after: { status: "ESCALATED" as const, note }, dispute: await adminGet(d.id) };
};

/**
 * Resolve = decide. DISMISS closes it with no money moving. REFUND / PARTIAL_REFUND create the refund through the Phase 7 refund
 * service and approve it (gateway + ledger) BEFORE the dispute is marked resolved, so a dispute never says "refunded" when the
 * money did not move. If the gateway refuses, the refund stays in the refunds queue, the dispute stays open and `refundId` remembers it,
 * so resolving again retries that same refund instead of creating a second one.
 */
const resolve = async (admin: { id: string; name: string }, ref: string, input: { resolution: DisputeResolution; amount?: number; note: string }) => {
  const d = await findAny(ref);
  if (d.status === "RESOLVED") throw new AppError("This dispute is already resolved", 409);
  const note = cleanHtml(input.note);
  if (!hasText(note, 3)) throw new AppError("Explain the decision — both sides will see it (at least 3 characters)", 400);

  let refundedCents = 0;
  let refundId = d.refundId;
  if (input.resolution !== "DISMISS") {
    const payment = await prisma.payment.findFirst({ where: { orderId: d.orderId, status: { in: ["PAID", "PARTIALLY_REFUNDED"] } } });
    let existing = refundId ? await prisma.refund.findUnique({ where: { id: refundId } }) : null;
    if (existing?.status === "REJECTED") { existing = null; refundId = null; }
    if (!existing && !payment) throw new AppError("This order has no paid online payment to refund. Dismiss the dispute, or settle it directly with the provider", 409);

    if (!existing) {
      const remaining = refundableCents(payment!);
      const cents = input.resolution === "REFUND" ? remaining : toCents(input.amount ?? 0);
      if (input.resolution === "PARTIAL_REFUND" && (cents <= 0 || cents > remaining)) throw new AppError(`Enter a refund amount between 0.01 and ${(remaining / 100).toFixed(2)}`, 400);
      if (cents <= 0) throw new AppError("There is nothing left to refund on this order", 409);
      const created = await refundService.request({ id: admin.id, role: "ADMIN" }, d.orderId, { reason: `<p>Dispute ${d.number}: ${stripHtml(note)}</p>`, amount: cents / 100 });
      refundId = created.id;
      await prisma.dispute.update({ where: { id: d.id }, data: { refundId } });
      existing = await prisma.refund.findUniqueOrThrow({ where: { id: created.id } });
    }
    if (existing.status === "REQUESTED" || existing.status === "APPROVED") {
      const r = await refundService.approve(admin.id, existing.id, `Dispute ${d.number}`);
      if (!r.ok) throw new AppError(`${r.message} The dispute stays open — try again shortly.`, 502);
    }
    refundedCents = toCents(existing.amount);
  }

  const summary = input.resolution === "DISMISS" ? "dismissed, no refund" : input.resolution === "REFUND" ? "full refund issued" : "partial refund issued";
  await prisma.$transaction(async (tx) => {
    const done = await tx.dispute.updateMany({
      where: { id: d.id, status: { not: "RESOLVED" } },
      data: { status: "RESOLVED", resolution: input.resolution, resolutionAmount: refundedCents ? fromCents(refundedCents) : null, resolutionNote: note, resolvedById: admin.id, resolvedAt: new Date(), refundId },
    });
    if (done.count !== 1) throw new AppError("This dispute was just resolved by someone else.", 409);
    await event(tx, d.id, "resolved", `Resolved: ${summary}`, admin.name);
  });
  await notifyDisputeResolved(d, summary);
  publish(d.customerId, "dispute:updated", { disputeId: d.id });
  publish(d.providerId, "dispute:updated", { disputeId: d.id });
  publishToRole("ADMIN", "dispute:updated", { disputeId: d.id });
  return { number: d.number, before: { status: d.status }, after: { status: "RESOLVED" as const, resolution: input.resolution, refundedAmount: refundedCents / 100 }, dispute: await adminGet(d.id) };
};

export const disputeService = { open, listMine, getForParty, partyMessage, addEvidence, list, adminGet, assign, setPriority, adminMessage, escalate, resolve, preview };
