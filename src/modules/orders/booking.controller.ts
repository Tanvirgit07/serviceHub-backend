import type { Request, Response } from "express";
import AppError from "../../errors/AppError.js";
import { auditFromRequest } from "../../utils/audit.js";
import catchAsync from "../../utils/catchAsync.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { adminCalendarQuery, adminOrderQuery, customerOrderQuery, providerCalendarQuery, providerOrderQuery, slotsQuery, type CreateOrderDto } from "./booking.validation.js";
import { orderAdminService as admin } from "./order.admin.service.js";
import { orderAvailabilityService as availability } from "./order.availability.service.js";
import { orderCustomerService as customer } from "./order.customer.service.js";
import { orderProviderService as provider, type ProviderAction } from "./order.provider.service.js";
import type { BlockedDateInput, WeeklyOverride } from "./order.availability.service.js";

const id = (req: Request) => String(req.params.id);
const body = <T>(req: Request) => req.body as T;
const ok = (res: Response, message: string, data?: unknown, statusCode = 200) => sendResponse(res, { statusCode, message, data: data as never });
const page = (res: Response, message: string, r: { items: unknown; meta: unknown }) => sendResponse(res, { statusCode: 200, message, data: r.items as never, meta: r.meta as never });

/* ---------------------------------- customer ---------------------------------- */
const slots = catchAsync(async (req, res) => ok(res, "Slots retrieved successfully", await customer.getSlots(id(req), parseQuery(slotsQuery, req.query).date)));
const create = catchAsync(async (req, res) => ok(res, "Order placed successfully", await customer.createOrder(req.user.id, body<CreateOrderDto>(req)), 201));
const listMine = catchAsync(async (req, res) => page(res, "Your orders retrieved successfully", await customer.listMine(req.user.id, parseQuery(customerOrderQuery, req.query))));
const getMine = catchAsync(async (req, res) => ok(res, "Order retrieved successfully", await customer.getMine(req.user.id, id(req))));
const reschedule = catchAsync(async (req, res) => ok(res, "Reschedule request sent to the provider", await customer.requestReschedule(req.user.id, id(req), body<{ scheduledAt: Date; note: string }>(req)), 201));

/** POST /orders/:id/cancel — the customer, or the provider of the order (who must give a reason). */
const cancel = catchAsync(async (req, res) => {
  const reason = body<{ reason: string }>(req).reason;
  if (req.user.role === "CUSTOMER") return ok(res, "Order cancelled successfully", await customer.cancelMine(req.user.id, id(req), reason));
  if (reason.length < 3) throw new AppError("Please write a reason (at least 3 characters)", 400);
  ok(res, "Order cancelled successfully", await provider.act(req.user.id, id(req), "cancel", reason));
});

/* ---------------------------------- provider ---------------------------------- */
const providerList = catchAsync(async (req, res) => page(res, "Orders retrieved successfully", await provider.list(req.user.id, parseQuery(providerOrderQuery, req.query))));
const providerGet = catchAsync(async (req, res) => ok(res, "Order retrieved successfully", await provider.get(req.user.id, id(req))));
const MESSAGES: Record<ProviderAction, string> = {
  accept: "Order accepted", decline: "Order declined", cancel: "Order cancelled", start: "Order started", complete: "Order completed", no_show: "Order marked as a no-show",
};
const action = (a: ProviderAction) => catchAsync(async (req, res) => {
  const b = body<{ reason?: string; code?: string; staffId?: string | null; staffIds?: string[] }>(req);
  ok(res, MESSAGES[a], await provider.act(req.user.id, id(req), a, b.reason, b.code, b.staffId, b.staffIds));
});
const assignStaff = catchAsync(async (req, res) => {
  const b = body<{ staffId?: string | null; staffIds?: string[] }>(req);
  ok(res, "Staff assignment updated", await provider.assignStaff(req.user.id, id(req), b.staffId ?? null, b.staffIds));
});
const decide = (approve: boolean) => catchAsync(async (req, res) =>
  ok(res, approve ? "Reschedule approved" : "Reschedule declined", await provider.decideReschedule(req.user.id, id(req), approve, body<{ note: string }>(req).note)));

const getAvailability = catchAsync(async (req, res) => ok(res, "Availability retrieved successfully", await availability.view(req.user.id)));
const saveAvailability = catchAsync(async (req, res) => ok(res, "Availability saved", await availability.save(req.user.id, body<{ override?: WeeklyOverride; blockedDates?: BlockedDateInput[] }>(req))));
const addBlockedDate = catchAsync(async (req, res) => ok(res, "Date blocked", await availability.addBlockedDate(req.user.id, body<BlockedDateInput>(req)), 201));
const removeBlockedDate = catchAsync(async (req, res) => { await availability.removeBlockedDate(req.user.id, id(req)); ok(res, "Date unblocked"); });
const providerCalendar = catchAsync(async (req, res) => {
  const q = parseQuery(providerCalendarQuery, req.query);
  ok(res, "Calendar retrieved successfully", await availability.calendar({ providerId: req.user.id }, req.user.id, q.from, q.to));
});

/* ------------------------------------- admin ------------------------------------- */
const adminList = catchAsync(async (req, res) => page(res, "Orders retrieved successfully", await admin.list(parseQuery(adminOrderQuery, req.query))));
const adminGet = catchAsync(async (req, res) => ok(res, "Order retrieved successfully", await admin.get(id(req))));
const adminCancel = catchAsync(async (req, res) => {
  const reason = body<{ reason: string }>(req).reason;
  const r = await admin.cancel(req.user.id, id(req), reason);
  await auditFromRequest(req, { action: "order.cancelled", summary: "Force-cancelled order", entityType: "Order", entityId: id(req), entityLabel: r.number, before: r.before, after: r.after, metadata: { reason } });
  ok(res, "Order cancelled", r.order);
});
const adminNote = catchAsync(async (req, res) => {
  const note = body<{ note: string }>(req).note;
  const r = await admin.addNote(req.user.id, id(req), note);
  await auditFromRequest(req, { action: "order.note", summary: "Added a note to order", entityType: "Order", entityId: id(req), entityLabel: r.number, after: { note } });
  ok(res, "Note added", r.order, 201);
});
const adminCalendar = catchAsync(async (req, res) => ok(res, "Bookings calendar retrieved successfully", await admin.calendar(parseQuery(adminCalendarQuery, req.query))));

export const bookingController = {
  slots, create, listMine, getMine, reschedule, cancel,
  providerList, providerGet, accept: action("accept"), decline: action("decline"), start: action("start"), complete: action("complete"), noShow: action("no_show"),
  assignStaff, approveReschedule: decide(true), rejectReschedule: decide(false),
  getAvailability, saveAvailability, addBlockedDate, removeBlockedDate, providerCalendar,
  adminList, adminGet, adminCancel, adminNote, adminCalendar,
};
