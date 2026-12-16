import { notifyRefundDecided, notifyRefundRequested } from "./payment.notify.js";
import { Prisma } from "../../generated/prisma/client.js";
import type { OrderActor, RefundStatus } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { sanitizeHtml, stripHtml } from "../../utils/sanitizeHtml.js";
import { logger } from "../../utils/logger.js";
import { scheduledRange } from "../orders/order.shared.js";
import { getSetting } from "../platform/platform.service.js";
import { getGateway } from "./gateway/gateway.js";
import { fromCents, num, toCents } from "./money.js";
import { paymentInclude, toRefundDto } from "./payment.dto.js";
import { applyRefund, createRefundRow, lockOrder, refundableCents } from "./settle.js";

export const REFUND_STATUSES = ["REQUESTED", "APPROVED", "REJECTED", "PROCESSED"] as const;
export const REFUND_SORTS = ["newest", "oldest", "amount_desc", "amount_asc"] as const;

/* ---------------------------------------------------- request ---------------------------------------------------- */
export interface RefundRequestInput { reason: string; amount?: number }

/**
 * A customer asks for money back on a paid order of theirs. Amount defaults to everything still refundable and may
 * never exceed it. One open request per payment at a time (also enforced by a partial unique index).
 */
const request = async (actor: { id: string; role: OrderActor }, orderId: string, input: RefundRequestInput) => {
  const order = await prisma.order.findFirst({ where: { id: orderId, ...(actor.role === "CUSTOMER" ? { customerId: actor.id } : {}) }, select: { id: true } });
  if (!order) throw new AppError("Order not found", 404);
  const reason = sanitizeHtml(input.reason);
  if (stripHtml(reason).trim().length < 3) throw new AppError("Please explain why you are asking for a refund (at least 3 characters)", 400);

  const created = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, order.id);
    const payment = await tx.payment.findFirst({ where: { orderId, status: { in: ["PAID", "PARTIALLY_REFUNDED"] } } });
    if (!payment) throw new AppError("Only a paid order can be refunded", 409);
    if (payment.method === "CASH") throw new AppError("Cash payments cannot be refunded through the platform. Please resolve directly with the provider or contact support.", 409);
    const remaining = refundableCents(payment);
    const amountCents = input.amount === undefined ? remaining : toCents(input.amount);
    if (amountCents <= 0) throw new AppError("The refund amount must be greater than zero", 400);
    if (amountCents > remaining) throw new AppError(`You can ask for at most ${(remaining / 100).toFixed(2)} on this order`, 400);
    const existing = await tx.refund.findFirst({
      where: { paymentId: payment.id, status: { in: ["REQUESTED", "APPROVED", "PROCESSED"] } },
      select: { status: true },
    });
    if (existing) {
      throw new AppError(
        existing.status === "PROCESSED"
          ? "A refund has already been processed for this order"
          : "A refund request for this order is already being reviewed",
        409,
      );
    }
    return createRefundRow(tx, payment, { amountCents, reason, byId: actor.id, byRole: actor.role });
  }).catch((e: unknown) => {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new AppError("A refund request for this order is already being reviewed", 409);
    throw e;
  });
  await notifyRefundRequested(created.id);
  return toRefundDto(created);
};

const listMine = async (customerId: string, q: { page?: string; limit?: string }) => {
  const pagination = getPagination(q);
  const where = { customerId };
  const [rows, total] = await Promise.all([
    prisma.refund.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.refund.count({ where }),
  ]);
  return { items: rows.map(toRefundDto), meta: paginationMeta(pagination, total) };
};

/* ---------------------------------------------------- admin ---------------------------------------------------- */
const adminInclude = { payment: { include: paymentInclude } } satisfies Prisma.RefundInclude;
type AdminRow = Prisma.RefundGetPayload<{ include: typeof adminInclude }>;

const namesOf = async (ids: (string | null)[]) => {
  const unique = [...new Set(ids.filter((i): i is string => !!i))];
  const rows = unique.length ? await prisma.account.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } }) : [];
  return new Map(rows.map((a) => [a.id, a.name]));
};

const toAdminDto = (r: AdminRow, names: Map<string, string>) => ({
  ...toRefundDto(r),
  originalAmount: num(r.payment.amount),
  failureReason: r.failureReason,
  gatewayRef: r.gatewayRef,
  requestedBy: { id: r.requestedById, role: r.requestedByRole, name: r.requestedById ? names.get(r.requestedById) ?? null : "ServiceHub" },
  decidedBy: r.decidedById ? { id: r.decidedById, name: names.get(r.decidedById) ?? null } : null,
  payment: { id: r.payment.id, number: r.payment.number, method: r.payment.method, status: r.payment.status, refundedAmount: num(r.payment.refundedAmount) },
  order: { id: r.payment.order.id, number: r.payment.order.number, status: r.payment.order.status },
  customer: r.payment.order.customer,
  provider: { id: r.payment.order.provider.id, name: r.payment.order.provider.businessProfile?.businessName ?? r.payment.order.provider.name },
});

export interface AdminRefundQuery { page?: string; limit?: string; search?: string; status?: RefundStatus[]; sort: (typeof REFUND_SORTS)[number]; from?: string; to?: string; providerId?: string; customerId?: string }
const ORDER_BY: Record<AdminRefundQuery["sort"], Prisma.RefundOrderByWithRelationInput[]> = {
  newest: [{ createdAt: "desc" }, { id: "asc" }], oldest: [{ createdAt: "asc" }, { id: "asc" }], amount_desc: [{ amount: "desc" }, { id: "asc" }], amount_asc: [{ amount: "asc" }, { id: "asc" }],
};

const list = async (q: AdminRefundQuery) => {
  const pagination = getPagination(q);
  const { timezone } = await getSetting("general");
  const range = scheduledRange(timezone, q.from, q.to) as Prisma.DateTimeFilter | undefined;
  const c = (s: string) => ({ contains: s, mode: "insensitive" as const });
  const filters: Prisma.RefundWhereInput[] = [];
  if (q.search) filters.push({ OR: [{ number: c(q.search) }, { payment: { number: c(q.search) } }, { payment: { order: { number: c(q.search) } } }, { payment: { order: { customer: { OR: [{ name: c(q.search) }, { email: c(q.search) }] } } } }] });
  if (range) filters.push({ createdAt: range });
  if (q.providerId) filters.push({ providerId: q.providerId });
  if (q.customerId) filters.push({ customerId: q.customerId });
  const where: Prisma.RefundWhereInput = { AND: [...filters, ...(q.status?.length ? [{ status: { in: q.status } }] : [])] };
  const [rows, total, grouped, amounts] = await Promise.all([
    prisma.refund.findMany({ where, include: adminInclude, orderBy: ORDER_BY[q.sort], skip: pagination.skip, take: pagination.take }),
    prisma.refund.count({ where }),
    prisma.refund.groupBy({ by: ["status"], where: { AND: filters }, _count: { _all: true } }),
    prisma.refund.groupBy({ by: ["status"], where: { AND: filters }, _sum: { amount: true } }),
  ]);
  const counts = Object.fromEntries(REFUND_STATUSES.map((s) => [s, 0])) as Record<RefundStatus, number>;
  for (const g of grouped) counts[g.status] = g._count._all;
  const sum = (s: RefundStatus) => toCents(amounts.find((a) => a.status === s)?._sum.amount ?? 0) / 100;
  const names = await namesOf(rows.flatMap((r) => [r.requestedById, r.decidedById]));
  return { items: rows.map((r) => toAdminDto(r, names)), meta: { ...paginationMeta(pagination, total), counts, totals: { requested: sum("REQUESTED"), processed: sum("PROCESSED") } } };
};

const getRow = async (id: string) => {
  const row = await prisma.refund.findUnique({ where: { id }, include: adminInclude });
  if (!row) throw new AppError("Refund not found", 404);
  return row;
};
const get = async (id: string) => {
  const row = await getRow(id);
  return toAdminDto(row, await namesOf([row.requestedById, row.decidedById]));
};

export type ApproveResult =
  | { ok: true; number: string; before: { status: RefundStatus }; after: { status: RefundStatus; amount: number; gatewayRef: string | null }; refund: Awaited<ReturnType<typeof get>> }
  | { ok: false; number: string; message: string };

/**
 * Approve = claim (REQUESTED → APPROVED) → gateway refund → in ONE transaction: PROCESSED + reversing ledger lines +
 * payment/order status. If the gateway refuses, the claim is undone (back to REQUESTED, reason stored) and nothing is
 * booked — the books never show money that did not move. A refund stuck in APPROVED (crash after the gateway call) is
 * finished by approving it again: the gateway call is idempotent on the refund id.
 */
const approve = async (adminId: string, id: string, note: string, amount?: number): Promise<ApproveResult> => {
  const row = await getRow(id);
  if (row.status !== "REQUESTED" && row.status !== "APPROVED") throw new AppError(`A refund that is ${row.status.toLowerCase()} cannot be approved`, 409);
  const { payment } = row;
  const remainingCents = refundableCents(payment);
  const requestedCents = toCents(row.amount);
  let approveCents = requestedCents;
  if (row.status === "REQUESTED" && amount !== undefined) {
    const nextCents = toCents(amount);
    if (nextCents <= 0) throw new AppError("The refund amount must be greater than zero", 400);
    if (nextCents > remainingCents) throw new AppError(`You can refund at most ${(remainingCents / 100).toFixed(2)} on this payment`, 400);
    approveCents = nextCents;
  }
  if (!["PAID", "PARTIALLY_REFUNDED"].includes(payment.status) || approveCents > remainingCents) throw new AppError("This payment can no longer be refunded by that amount", 409);

  if (row.status === "REQUESTED") {
    const claimed = await prisma.refund.updateMany({
      where: { id, status: "REQUESTED" },
      data: {
        status: "APPROVED", decidedById: adminId, decidedAt: new Date(), decisionNote: stripHtml(note).trim(), failureReason: null,
        ...(approveCents !== requestedCents ? { amount: fromCents(approveCents) } : {}),
      },
    });
    if (claimed.count !== 1) throw new AppError("This refund was just decided by someone else. Refresh and check its status.", 409);
  }

  let gatewayRef: string | null = null;
  if (payment.method !== "CASH") {
    try {
      if (!payment.gatewayRef) throw new Error("The payment has no gateway reference");
      gatewayRef = (await getGateway(payment.gateway).refund({ paymentId: payment.id, gatewayRef: payment.gatewayRef, amount: approveCents / 100, currency: payment.currency, reason: stripHtml(row.reason).trim().slice(0, 200), idempotencyKey: row.id })).ref;
    } catch (e) {
      const message = e instanceof Error ? e.message : "The gateway refused the refund";
      logger.error("gateway refund failed", { refundId: id, error: message });
      await prisma.refund.updateMany({ where: { id, status: "APPROVED" }, data: { status: "REQUESTED", failureReason: message.slice(0, 300) } });
      return { ok: false, number: row.number, message: "The payment gateway could not process the refund. It stays in the queue; try again later." };
    }
  }

  await prisma.$transaction(async (tx) => {
    await lockOrder(tx, row.orderId);
    const done = await tx.refund.updateMany({ where: { id, status: "APPROVED" }, data: { status: "PROCESSED", processedAt: new Date(), gatewayRef } });
    if (done.count !== 1) throw new AppError("This refund was just processed by someone else.", 409);
    const transactionId = await applyRefund(tx, payment.id, id, approveCents);
    await tx.refund.update({ where: { id }, data: { ledgerTransactionId: transactionId } });
  });
  await notifyRefundDecided(id, "PROCESSED");
  return { ok: true, number: row.number, before: { status: row.status }, after: { status: "PROCESSED", amount: approveCents / 100, gatewayRef }, refund: await get(id) };
};

const reject = async (adminId: string, id: string, note: string) => {
  const row = await getRow(id);
  const res = await prisma.refund.updateMany({ where: { id, status: "REQUESTED" }, data: { status: "REJECTED", decidedById: adminId, decidedAt: new Date(), decisionNote: stripHtml(note).trim() } });
  if (res.count !== 1) throw new AppError(`A refund that is ${row.status.toLowerCase()} cannot be rejected`, 409);
  await notifyRefundDecided(id, "REJECTED");
  return { number: row.number, before: { status: row.status }, after: { status: "REJECTED" as const, decisionNote: stripHtml(note).trim() }, refund: await get(id) };
};

export const refundService = { request, listMine, list, get, approve, reject };
