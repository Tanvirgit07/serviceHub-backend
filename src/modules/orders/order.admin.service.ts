import type { OrderStatus } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getSetting } from "../platform/platform.service.js";
import { listOrders, type OrderListQuery } from "./order.list.js";
import { orderAvailabilityService } from "./order.availability.service.js";
import { addEvent, applyTransition, detailInclude, getActor, toDetailDto } from "./order.shared.js";
import { notifyOrderEvent } from "./order.notify.js";

const list = (q: OrderListQuery) => listOrders({}, q, "admin");

const get = async (id: string) => {
  const [row, { timezone }, ledgerRows] = await Promise.all([
    prisma.order.findUnique({ where: { id }, include: detailInclude }),
    getSetting("general"),
    prisma.staffLedgerEntry.findMany({
      where: { orderId: id },
      include: { staff: { select: { id: true, name: true, role: true } } },
      orderBy: { createdAt: "asc" },
    }),
  ]);
  if (!row) throw new AppError("Order not found", 404);
  return {
    ...toDetailDto(row, timezone, true),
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

/** Force-cancel: any order that has not finished yet. Returns before/after for the audit log. */
const cancel = async (adminId: string, id: string, reason: string) => {
  const order = await prisma.order.findUnique({ where: { id } });
  if (!order) throw new AppError("Order not found", 404);
  await applyTransition(order, "CANCELLED", await getActor(adminId, "ADMIN"), {
    type: "cancelled", title: "Cancelled by an administrator", note: reason, data: { cancelledAt: new Date(), cancelledBy: "ADMIN", cancelReason: reason },
  });
  return { number: order.number, before: { status: order.status }, after: { status: "CANCELLED", cancelReason: reason }, order: await get(id) };
};

/** Internal note on the timeline — visible to admins only. */
const addNote = async (adminId: string, id: string, note: string) => {
  const order = await prisma.order.findUnique({ where: { id } });
  if (!order) throw new AppError("Order not found", 404);
  const event = await addEvent(prisma, id, await getActor(adminId, "ADMIN"), { type: "admin_note", title: "Admin note", note, fromStatus: order.status, toStatus: order.status, internal: true });
  await notifyOrderEvent(order, event);
  return { number: order.number, order: await get(id) };
};

const calendar = (q: { from: string; to: string; providerId?: string; status?: OrderStatus }) =>
  orderAvailabilityService.calendar(
    { ...(q.providerId ? { providerId: q.providerId } : {}), ...(q.status ? { status: q.status } : {}) },
    q.providerId ?? null, q.from, q.to,
  );

export const orderAdminService = { list, get, cancel, addNote, calendar };
