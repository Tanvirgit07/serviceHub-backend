import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { dayRangeUtc, localParts } from "../../utils/timezone.js";
import { getSetting } from "../platform/platform.service.js";
import { publicWhere } from "../service/service.shared.js";
import { listOrders, type OrderListQuery } from "./order.list.js";
import { assertSlotBookable, buildSlots, DEFAULT_DURATION_MINUTES } from "./order.slots.js";
import {
  addEvent, applyTransition, computePricing, detailInclude, getActor, loadBookingContext, lockProvider, notifyAll, toDetailDto,
  type Actor, type BookingContext,
} from "./order.shared.js";
import { notifyOrderEvent } from "./order.notify.js";
import { assertCashAllowed, isCashCodeOrder, newCompletionCode } from "../payments/cash.rules.js";

const bookableService = async (serviceId: string) => {
  const service = await prisma.service.findFirst({ where: { id: serviceId, ...publicWhere(true) }, select: { id: true, title: true, price: true, duration: true, availability: true, providerId: true } });
  if (!service) throw new AppError("Service not found", 404);
  return service;
};

const assertAccepting = (service: { availability: boolean }, ctx: BookingContext) => {
  if (!service.availability) throw new AppError("This service is not available for booking right now", 409);
  if (ctx.business.status !== "VERIFIED" || !ctx.business.isAcceptingOrders) throw new AppError("This provider is not accepting bookings right now", 409);
};

/** GET /services/:id/slots — public. */
const getSlots = async (serviceId: string, date: string) => {
  const service = await bookableService(serviceId);
  const ctx = await loadBookingContext(service.providerId);
  assertAccepting(service, ctx);
  return buildSlots(prisma, { providerId: service.providerId, durationMinutes: service.duration, date, ctx });
};

export interface CreateOrderInput { serviceId: string; scheduledAt: Date; addressId: string; notes: string; paymentMethod?: "CARD" | "BKASH" | "NAGAD" | "CASH"; confirmDuplicate?: boolean }

const createOrder = async (customerId: string, input: CreateOrderInput) => {
  const service = await bookableService(input.serviceId);
  const ctx = await loadBookingContext(service.providerId);
  assertAccepting(service, ctx);

  const address = await prisma.address.findFirst({ where: { id: input.addressId, accountId: customerId } });
  if (!address) throw new AppError("Choose one of your saved addresses", 400);
  if (input.paymentMethod) {
    const key = input.paymentMethod.toLowerCase();
    const enabled = (ctx.platformPayments as Record<string, boolean>)[key] && (ctx.settings.payments as Record<string, boolean>)[key];
    if (!enabled) throw new AppError("This payment method is not accepted for this provider", 400);
  }

  const pricing = computePricing(service.price, ctx);
  if (input.paymentMethod === "CASH") await assertCashAllowed(customerId, service.providerId, pricing.total);
  const duration = service.duration ?? DEFAULT_DURATION_MINUTES;
  const customer = await getActor(customerId, "CUSTOMER");
  const autoConfirm = ctx.settings.booking.autoAccept && !ctx.platform.requireProviderAccept;

  const { order, events } = await prisma.$transaction(async (tx) => {
    await lockProvider(tx, service.providerId); // from here on nobody else can book this provider until we commit
    const slot = await assertSlotBookable(tx, { providerId: service.providerId, durationMinutes: service.duration, scheduledAt: input.scheduledAt, ctx });
    // Booking the same service again is legitimate (two ACs, a follow-up…), but the same service on the SAME DAY is far more often an accident
    // (double click, back-button resubmit). Ask once; the provider lock above makes this check race-free against a double submit.
    if (!input.confirmDuplicate) {
      const day = localParts(new Date(slot.start), ctx.timezone).date;
      const { start, end } = dayRangeUtc(day, ctx.timezone);
      const same = await tx.order.findFirst({ where: { customerId, serviceId: service.id, status: { in: ["PENDING", "CONFIRMED", "IN_PROGRESS"] }, scheduledAt: { gte: start, lt: end } }, select: { number: true, slot: true } });
      if (same) throw new AppError(`You already have this service booked on ${day} (${same.slot}, order ${same.number}). Book it again anyway?`, 409, "DUPLICATE_BOOKING");
    }
    const order = await tx.order.create({
      data: {
        customerId, serviceId: service.id, providerId: service.providerId, status: autoConfirm ? "CONFIRMED" : "PENDING",
        scheduledAt: new Date(slot.start), endsAt: new Date(slot.end), slot: slot.label, durationMinutes: duration,
        addressId: address.id, addressSnapshot: { label: address.label, line1: address.line1, area: address.area, city: address.city } as Prisma.InputJsonValue,
        notes: input.notes, paymentMethod: input.paymentMethod, completionCode: newCompletionCode(), ...pricing,
      },
    });
    const events = [await addEvent(tx, order.id, customer, { type: "created", title: "Order placed", note: input.notes ? "The customer left a note." : "", toStatus: "PENDING" })];
    if (autoConfirm) events.push(await addEvent(tx, order.id, { id: null, name: "ServiceHub", role: "SYSTEM" }, { type: "confirmed", title: "Booking confirmed automatically", fromStatus: "PENDING", toStatus: "CONFIRMED" }));
    return { order, events };
  });
  await notifyAll(order, events);
  return getMine(customerId, order.id);
};

const own = (customerId: string, id: string): Prisma.OrderWhereInput => ({ id, customerId });

const listMine = (customerId: string, q: OrderListQuery) => listOrders({ customerId }, q, "customer");

const getMine = async (customerId: string, id: string) => {
  const [row, { timezone }] = await Promise.all([prisma.order.findFirst({ where: own(customerId, id), include: detailInclude }), getSetting("general")]);
  if (!row) throw new AppError("Order not found", 404);
  // Only the customer ever sees the code (never providers or admins): they read it out once the work is done and the cash is handed over.
  return { ...toDetailDto(row, timezone), completionCode: isCashCodeOrder(row) ? row.completionCode : null };
};

/** Customers may cancel while the order is PENDING or CONFIRMED. A confirmed order cancelled inside the free window is flagged. */
const cancelMine = async (customerId: string, id: string, reason: string) => {
  const order = await prisma.order.findFirst({ where: own(customerId, id) });
  if (!order) throw new AppError("Order not found", 404);
  if (order.status !== "PENDING" && order.status !== "CONFIRMED") throw new AppError(`An order that is ${order.status.toLowerCase().replace("_", " ")} cannot be cancelled`, 409);

  let late = false;
  if (order.status === "CONFIRMED" && order.scheduledAt) {
    const ctx = await loadBookingContext(order.providerId);
    const windowHours = Math.max(ctx.platform.cancellationHours, ctx.settings.booking.cancellationHours);
    late = order.scheduledAt.getTime() - Date.now() < windowHours * 3_600_000;
  }
  const actor = await getActor(customerId, "CUSTOMER");
  await applyTransition(order, "CANCELLED", actor, {
    type: "cancelled", title: late ? "Cancelled by the customer (late cancellation)" : "Cancelled by the customer", note: reason,
    data: { cancelledAt: new Date(), cancelledBy: "CUSTOMER", cancelReason: reason, lateCancellation: late },
  });
  return getMine(customerId, id);
};

const requestReschedule = async (customerId: string, id: string, input: { scheduledAt: Date; note: string }) => {
  const order = await prisma.order.findFirst({ where: own(customerId, id) });
  if (!order) throw new AppError("Order not found", 404);
  const ctx = await loadBookingContext(order.providerId);
  if (!ctx.platform.allowReschedule) throw new AppError("Rescheduling is turned off on this platform", 403);
  if (order.status !== "PENDING" && order.status !== "CONFIRMED") throw new AppError(`An order that is ${order.status.toLowerCase().replace("_", " ")} cannot be rescheduled`, 409);
  if (!order.scheduledAt) throw new AppError("This order has no schedule to change", 409);
  if (order.scheduledAt.getTime() === input.scheduledAt.getTime()) throw new AppError("Choose a different time", 400);

  const actor: Actor = await getActor(customerId, "CUSTOMER");
  const event = await prisma.$transaction(async (tx) => {
    await lockProvider(tx, order.providerId);
    if (await tx.rescheduleRequest.count({ where: { orderId: order.id, status: "PENDING" } })) throw new AppError("There is already a reschedule request waiting for the provider", 409);
    const fresh = await tx.order.findFirst({ where: { id: order.id, status: order.status }, select: { id: true } });
    if (!fresh) throw new AppError("This order was just changed by someone else. Refresh and try again.", 409);
    const slot = await assertSlotBookable(tx, { providerId: order.providerId, durationMinutes: order.durationMinutes, scheduledAt: input.scheduledAt, ctx, excludeOrderId: order.id });
    await tx.rescheduleRequest.create({ data: { orderId: order.id, requestedById: customerId, newScheduledAt: new Date(slot.start), newEndsAt: new Date(slot.end), newSlot: slot.label, note: input.note } });
    const day = localParts(new Date(slot.start), ctx.timezone).date;
    const event = await addEvent(tx, order.id, actor, { type: "reschedule_requested", title: `Reschedule requested for ${day}, ${slot.label}`, note: input.note, fromStatus: order.status, toStatus: order.status });
    return event;
  });
  await notifyOrderEvent(order, event);
  return getMine(customerId, id);
};

export const orderCustomerService = { getSlots, createOrder, listMine, getMine, cancelMine, requestReschedule };
