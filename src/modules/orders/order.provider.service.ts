import type { Order } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { localParts } from "../../utils/timezone.js";
import { getSetting } from "../platform/platform.service.js";
import { listOrders, type OrderListQuery } from "./order.list.js";
import { ACTIVE_STATUSES } from "./order.rules.js";
import { assertSlotBookable } from "./order.slots.js";
import { addEvent, applyTransition, detailInclude, getActor, loadBookingContext, lockProvider, toDetailDto } from "./order.shared.js";
import { notifyOrderEvent } from "./order.notify.js";
import { codesMatch, isCashCodeOrder, MAX_CODE_ATTEMPTS } from "../payments/cash.rules.js";

const noun = (s: string) => s.toLowerCase().replace("_", " ");

/** Ownership is part of the query: someone else's order simply does not exist for this provider (404). */
const findOwn = async (providerId: string, id: string): Promise<Order> => {
  const order = await prisma.order.findFirst({ where: { id, providerId } });
  if (!order) throw new AppError("Order not found", 404);
  return order;
};

const list = (providerId: string, q: OrderListQuery) => listOrders({ providerId }, q, "provider");

const get = async (providerId: string, id: string) => {
  const [row, { timezone }, ledgerRows] = await Promise.all([
    prisma.order.findFirst({ where: { id, providerId }, include: detailInclude }),
    getSetting("general"),
    prisma.staffLedgerEntry.findMany({
      where: { orderId: id, business: { accountId: providerId } },
      include: { staff: { select: { id: true, name: true, role: true } } },
      orderBy: { createdAt: "asc" },
    }),
  ]);
  if (!row) throw new AppError("Order not found", 404);
  return {
    ...toDetailDto(row, timezone),
    staffPayouts: ledgerRows.map((e) => ({
      id: e.id,
      staffId: e.staffId,
      staffName: e.staff.name,
      staffRole: e.staff.role,
      amount: Number(e.amount),
      status: e.status,
      note: e.note,
      paidAt: e.paidAt,
    })),
  };
};

type Action = "accept" | "decline" | "cancel" | "start" | "complete" | "no_show";
interface Step { verb: string; to: "CONFIRMED" | "CANCELLED" | "IN_PROGRESS" | "COMPLETED" | "NO_SHOW"; type: string; title: string; from: readonly string[] }
const STEPS: Record<Action, Step> = {
  accept: { verb: "accepted", to: "CONFIRMED", type: "confirmed", title: "Accepted by the provider", from: ["PENDING"] },
  decline: { verb: "declined", to: "CANCELLED", type: "declined", title: "Declined by the provider", from: ["PENDING"] },
  cancel: { verb: "cancelled", to: "CANCELLED", type: "cancelled", title: "Cancelled by the provider", from: ["PENDING", "CONFIRMED"] },
  start: { verb: "started", to: "IN_PROGRESS", type: "started", title: "Work started", from: ["CONFIRMED"] },
  complete: { verb: "completed", to: "COMPLETED", type: "completed", title: "Marked as completed", from: ["CONFIRMED", "IN_PROGRESS"] },
  no_show: { verb: "marked as a no-show", to: "NO_SHOW", type: "no_show", title: "Customer did not show up", from: ["CONFIRMED"] },
};

/** A cash job is completed only with the customer's 4-digit code (proof that the customer is there, the work is done and the cash changed hands). */
export const verifyCompletionCode = async (order: Order, code: string | undefined) => {
  if (order.completionAttempts >= MAX_CODE_ATTEMPTS) throw new AppError("Too many wrong codes. Ask the customer to contact support — the booking is completed automatically if nobody reports a problem.", 409, "COMPLETION_CODE_LOCKED");
  if (!code) throw new AppError("Ask the customer for their 4-digit completion code and enter it to finish this cash job.", 400, "COMPLETION_CODE_REQUIRED");
  if (codesMatch(code, order.completionCode!)) return;
  const { completionAttempts } = await prisma.order.update({ where: { id: order.id }, data: { completionAttempts: { increment: 1 } }, select: { completionAttempts: true } });
  const left = Math.max(0, MAX_CODE_ATTEMPTS - completionAttempts);
  throw new AppError(left > 0 ? `That code is not correct. ${left} ${left === 1 ? "try" : "tries"} left.` : "That code is not correct and the limit is reached. Ask the customer to contact support.", 400, "COMPLETION_CODE_INVALID");
};

/** Validate that `staffId` belongs to this provider's business, is ACTIVE, and has no overlapping booking. */
const assertStaffAvailable = async (providerId: string, order: Order, staffId: string) => {
  const staff = await prisma.staffMember.findFirst({ where: { id: staffId, business: { accountId: providerId } } });
  if (!staff) throw new AppError("Staff member not found", 404);
  if (staff.status !== "ACTIVE") throw new AppError("This staff member is not active", 409);
  if (order.scheduledAt && order.endsAt) {
    const clash = await prisma.order.findFirst({
      where: {
        OR: [{ assignedStaffId: staffId }, { staffAssignments: { some: { staffId } } }],
        id: { not: order.id },
        status: { in: [...ACTIVE_STATUSES] },
        scheduledAt: { lt: order.endsAt },
        endsAt: { gt: order.scheduledAt },
      },
      select: { number: true },
    });
    if (clash) throw new AppError(`${staff.name} is already assigned to ${clash.number} at that time`, 409);
  }
  return staff;
};

const normalizeTeam = (staffId?: string | null, staffIds?: string[]) => {
  const unique = Array.from(new Set([...(staffId ? [staffId] : []), ...(staffIds ?? [])]));
  return { leadId: staffId ?? unique[0] ?? null, teamIds: unique };
};

/** accept | decline | cancel | start | complete | no_show — the provider of that order only. `reason` is required for decline and cancel (checked by the validation). */
const act = async (providerId: string, id: string, action: Action, reason = "", code?: string, staffId?: string | null, staffIds?: string[]) => {
  const order = await findOwn(providerId, id);
  const step = STEPS[action];
  if (!step.from.includes(order.status)) throw new AppError(`An order that is ${noun(order.status)} cannot be ${step.verb}`, 409);
  if (action === "no_show" && order.scheduledAt && order.scheduledAt.getTime() > Date.now()) throw new AppError("A no-show can only be recorded once the booking time has passed", 409);

  const { leadId, teamIds } = normalizeTeam(staffId, staffIds);

  if (action === "accept") {
    const biz = await prisma.businessProfile.findUnique({ where: { accountId: providerId }, select: { businessType: true } });
    if (biz?.businessType === "COMPANY" && !leadId) {
      throw new AppError("Please assign at least one lead staff member when accepting this booking.", 400, "STAFF_REQUIRED");
    }
  }

  if ((action === "start" || (action === "complete" && order.status === "CONFIRMED")) && !order.assignedStaffId) {
    const biz = await prisma.businessProfile.findUnique({ where: { accountId: providerId }, select: { businessType: true } });
    if (biz?.businessType === "COMPANY") {
      throw new AppError("Please assign a staff member before starting this job.", 409, "STAFF_REQUIRED");
    }
  }

  if ((action === "start" || action === "complete") && order.paymentMethod !== "CASH" && order.paymentStatus !== "PAID") {
    throw new AppError(
      action === "start"
        ? "Customer must complete online payment before starting this job."
        : "Customer must complete online payment before this job can be marked as completed.",
      409,
      "PAYMENT_REQUIRED",
    );
  }

  const assignedStaffNames: string[] = [];
  if (action === "accept" && teamIds.length > 0) {
    for (const sid of teamIds) {
      assignedStaffNames.push((await assertStaffAvailable(providerId, order, sid)).name);
    }
  }

  if (action === "complete" && isCashCodeOrder(order)) await verifyCompletionCode(order, code);

  const now = new Date();
  const data: Parameters<typeof applyTransition>[3]["data"] =
    step.to === "CANCELLED" ? { cancelledAt: now, cancelledBy: "PROVIDER", cancelReason: reason }
    : step.to === "IN_PROGRESS" ? { startedAt: now }
    : step.to === "COMPLETED" ? { completedAt: now, startedAt: order.startedAt ?? now }
    : action === "accept" && leadId ? { assignedStaffId: leadId }
    : undefined;
  const note = assignedStaffNames.length > 0 ? `Assigned to ${assignedStaffNames.join(", ")}` : reason;
  await applyTransition(order, step.to, await getActor(providerId, "PROVIDER"), { type: step.type, title: step.title, note, data });
  if (action === "accept" && teamIds.length > 0 && leadId) {
    await prisma.$transaction([
      prisma.orderStaffAssignment.deleteMany({ where: { orderId: order.id } }),
      prisma.orderStaffAssignment.createMany({
        data: teamIds.map((sid) => ({ orderId: order.id, staffId: sid, isLead: sid === leadId })),
      }),
    ]);
  }
  return get(providerId, id);
};

/** Assign (or clear with `null`) one or more staff members of the provider's own business. */
const assignStaff = async (providerId: string, id: string, staffId: string | null, staffIds?: string[]) => {
  const order = await findOwn(providerId, id);
  if (!ACTIVE_STATUSES.includes(order.status)) throw new AppError(`Staff cannot be changed on an order that is ${noun(order.status)}`, 409);
  const actor = await getActor(providerId, "PROVIDER");
  const { leadId, teamIds } = normalizeTeam(staffId, staffIds);

  const staffNames: string[] = [];
  for (const sid of teamIds) staffNames.push((await assertStaffAvailable(providerId, order, sid)).name);
  const event = await prisma.$transaction(async (tx) => {
    const res = await tx.order.updateMany({ where: { id: order.id, status: order.status }, data: { assignedStaffId: leadId } });
    if (res.count !== 1) throw new AppError("This order was just changed by someone else. Refresh and try again.", 409);
    await tx.orderStaffAssignment.deleteMany({ where: { orderId: order.id } });
    if (teamIds.length > 0 && leadId) {
      await tx.orderStaffAssignment.createMany({
        data: teamIds.map((sid) => ({ orderId: order.id, staffId: sid, isLead: sid === leadId })),
      });
    }
    return addEvent(tx, order.id, actor, { type: "staff_assigned", title: staffNames.length > 0 ? `Assigned to ${staffNames.join(", ")}` : "Staff assignment removed", fromStatus: order.status, toStatus: order.status });
  });
  await notifyOrderEvent(order, event);
  return get(providerId, id);
};

/** The provider approves or rejects the customer's reschedule request. */
const decideReschedule = async (providerId: string, requestId: string, approve: boolean, note: string) => {
  const request = await prisma.rescheduleRequest.findFirst({ where: { id: requestId, order: { providerId } }, include: { order: true } });
  if (!request) throw new AppError("Reschedule request not found", 404);
  const order = request.order;
  if (request.status !== "PENDING") throw new AppError(`This request was already ${request.status.toLowerCase()}`, 409);
  if (order.status !== "PENDING" && order.status !== "CONFIRMED") throw new AppError(`An order that is ${noun(order.status)} cannot be rescheduled`, 409);
  const [actor, ctx] = await Promise.all([getActor(providerId, "PROVIDER"), loadBookingContext(providerId)]);

  const event = await prisma.$transaction(async (tx) => {
    await lockProvider(tx, providerId);
    const res = await tx.rescheduleRequest.updateMany({ where: { id: request.id, status: "PENDING" }, data: { status: approve ? "APPROVED" : "REJECTED", decidedById: providerId, decidedAt: new Date(), decisionNote: note } });
    if (res.count !== 1) throw new AppError("This request was just decided by someone else.", 409);
    if (!approve) return addEvent(tx, order.id, actor, { type: "reschedule_rejected", title: "Reschedule request declined", note, fromStatus: order.status, toStatus: order.status });

    const slot = await assertSlotBookable(tx, { providerId, durationMinutes: order.durationMinutes, scheduledAt: request.newScheduledAt, ctx, excludeOrderId: order.id });
    const moved = await tx.order.updateMany({ where: { id: order.id, status: order.status }, data: { scheduledAt: new Date(slot.start), endsAt: new Date(slot.end), slot: slot.label } });
    if (moved.count !== 1) throw new AppError("This order was just changed by someone else. Refresh and try again.", 409);
    return addEvent(tx, order.id, actor, { type: "rescheduled", title: `Rescheduled to ${localParts(new Date(slot.start), ctx.timezone).date}, ${slot.label}`, note, fromStatus: order.status, toStatus: order.status });
  });
  await notifyOrderEvent(order, event);
  return get(providerId, order.id);
};

export const orderProviderService = { list, get, act, assignStaff, decideReschedule };
export type ProviderAction = Action;
