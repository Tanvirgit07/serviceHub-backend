import type { Request } from "express";
import { auditFromRequest } from "../../utils/audit.js";
import catchAsync from "../../utils/catchAsync.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { subscriptionAdminService as admin } from "./subscription.admin.service.js";
import { subscriptionService as svc } from "./subscription.service.js";
import { invoiceQuery, myInvoiceQuery, subscriptionQuery } from "./subscription.validation.js";

const id = (req: Request) => String(req.params.id);
type Res = Parameters<typeof sendResponse>[0];
const ok = (res: Res, message: string, data?: unknown, statusCode = 200) => sendResponse(res, { statusCode, message, data: data as never });
const page = (res: Res, message: string, r: { items: unknown; meta: unknown }) => sendResponse(res, { statusCode: 200, message, data: r.items as never, meta: r.meta as never });
const audit = (req: Request, action: string, entityType: string, entityId: string, label: string, before: Record<string, unknown>, after: Record<string, unknown>, summary?: string) =>
  auditFromRequest(req, { action, category: "FINANCE", entityType, entityId, entityLabel: label, before, after, ...(summary ? { summary } : {}) });

/* public + provider */
const plans = catchAsync(async (_req, res) => ok(res, "Plans retrieved successfully", await admin.publicPlans()));
const mine = catchAsync(async (req, res) => ok(res, "Subscription retrieved successfully", await svc.getMine(req.user.id)));
const subscribe = catchAsync(async (req, res) => ok(res, "Plan updated", await svc.subscribe(req.user.id, req.body), 201));
const cancel = catchAsync(async (req, res) => ok(res, "Subscription updated", await svc.cancel(req.user.id, req.body.reason)));
const resume = catchAsync(async (req, res) => ok(res, "Subscription resumed", await svc.resume(req.user.id)));
const myInvoices = catchAsync(async (req, res) => page(res, "Invoices retrieved successfully", await svc.listInvoices(req.user.id, parseQuery(myInvoiceQuery, req.query))));
const voidMine = catchAsync(async (req, res) => ok(res, "Invoice cancelled", await svc.voidPending(req.user.id, id(req))));

/* admin */
const adminPlans = catchAsync(async (_req, res) => ok(res, "Plans retrieved successfully", await admin.listPlans()));
const createPlan = catchAsync(async (req, res) => {
  const p = await admin.createPlan(req.body);
  await audit(req, "plan.create", "Plan", p.id, p.name, {}, { name: p.name, monthlyPrice: p.monthlyPrice, yearlyPrice: p.yearlyPrice });
  ok(res, "Plan created", p, 201);
});
const updatePlan = catchAsync(async (req, res) => {
  const r = await admin.updatePlan(id(req), req.body);
  await audit(req, "plan.update", "Plan", id(req), r.after.name, r.before, r.after);
  ok(res, "Plan updated", r.after);
});
const adminSubs = catchAsync(async (req, res) => page(res, "Subscriptions retrieved successfully", await admin.list(parseQuery(subscriptionQuery, req.query))));
const changePlan = catchAsync(async (req, res) => {
  const r = await admin.changePlan(id(req), req.body);
  await audit(req, "subscription.change_plan", "Subscription", r.subscription.id, r.number, r.before, r.after);
  ok(res, "Plan changed", r.subscription);
});
const adminCancel = catchAsync(async (req, res) => {
  const r = await admin.cancelByAdmin(id(req), req.body);
  await audit(req, "subscription.cancel", "Subscription", r.subscription.id, r.number, r.before, r.after);
  ok(res, "Subscription cancelled", r.subscription);
});
const reactivate = catchAsync(async (req, res) => {
  const r = await admin.reactivate(id(req), req.body);
  await audit(req, "subscription.reactivate", "Subscription", r.subscription.id, r.number, r.before, r.after);
  ok(res, "Subscription reactivated", r.subscription);
});
const adminInvoices = catchAsync(async (req, res) => page(res, "Invoices retrieved successfully", await admin.listInvoices(parseQuery(invoiceQuery, req.query))));
const markPaid = catchAsync(async (req, res) => {
  const r = await admin.markPaid(id(req), req.body);
  await audit(req, "subscription.invoice_paid", "SubscriptionInvoice", id(req), r.number, r.before, r.after, `Confirmed payment of subscription invoice ${r.number}`);
  ok(res, "Invoice marked as paid", r.invoice);
});
const voidInvoice = catchAsync(async (req, res) => {
  const r = await admin.voidInvoice(id(req), req.body);
  await audit(req, "subscription.invoice_void", "SubscriptionInvoice", id(req), r.number, r.before, r.after);
  ok(res, "Invoice voided", r.invoice);
});

export const subscriptionController = { plans, mine, subscribe, cancel, resume, myInvoices, voidMine, adminPlans, createPlan, updatePlan, adminSubs, changePlan, adminCancel, reactivate, adminInvoices, markPaid, voidInvoice };
