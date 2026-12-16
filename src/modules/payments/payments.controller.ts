import type { Request, Response } from "express";
import AppError from "../../errors/AppError.js";
import { auditFromRequest } from "../../utils/audit.js";
import catchAsync from "../../utils/catchAsync.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { commissionService } from "./commission.service.js";
import { earningsService } from "./earnings.service.js";
import { paymentAdminService } from "./payment.admin.service.js";
import { paymentService } from "./payment.service.js";
import { payoutMethodService } from "./payoutMethod.service.js";
import { stripeConnectService } from "./stripeConnect.service.js";
import { payoutService } from "./payout.service.js";
import { refundService } from "./refund.service.js";
import {
  adminPaymentQuery, adminPayoutQuery, adminRefundQuery, customerPaymentQuery, ledgerQuery, pageQuery, providerPayoutQuery, receiptQuery, reportQuery, ruleQuery, transactionQuery,
} from "./payments.validation.js";

const id = (req: Request) => String(req.params.id);
const body = <T>(req: Request) => req.body as T;
const ok = (res: Response, message: string, data?: unknown, statusCode = 200) => sendResponse(res, { statusCode, message, data: data as never });
const page = (res: Response, message: string, r: { items: unknown; meta: unknown }) => sendResponse(res, { statusCode: 200, message, data: r.items as never, meta: r.meta as never });
const csvResponse = (res: Response, filename: string, csv: string) => {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(csv);
};

/* ---------------------------------------------- customer & gateway ---------------------------------------------- */
const checkout = catchAsync(async (req, res) => {
  const r = await paymentService.checkout(req.user.id, body(req));
  ok(res, r.next === "cash_on_service" ? "Cash payment noted — pay the provider after the service" : "Payment session created", r, 201);
});
const sandboxComplete = catchAsync(async (req, res) => ok(res, "Sandbox payment processed", await paymentService.sandboxComplete(req.user.id, body(req))));
const listMine = catchAsync(async (req, res) => page(res, "Your payments retrieved successfully", await paymentService.listMine(req.user.id, parseQuery(customerPaymentQuery, req.query))));
const getMine = catchAsync(async (req, res) => ok(res, "Payment retrieved successfully", await paymentService.getMine(req.user.id, id(req))));
const listMyRefunds = catchAsync(async (req, res) => page(res, "Your refunds retrieved successfully", await refundService.listMine(req.user.id, parseQuery(pageQuery, req.query))));
const refundRequest = catchAsync(async (req, res) => ok(res, "Refund request sent", await refundService.request({ id: req.user.id, role: "CUSTOMER" }, id(req), body(req)), 201));

/** HTML by default (open it in a tab / print it), `?format=json` for the data. */
const receipt = catchAsync(async (req, res) => {
  const { format } = parseQuery(receiptQuery, req.query);
  if (format === "json") return ok(res, "Receipt retrieved successfully", await paymentService.receipt(req.user, id(req)));
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
  res.send(await paymentService.receiptHtml(req.user, id(req)));
});

/** Server-to-server: no login, authenticated by the HMAC signature alone. Always answers 200 for a valid notification (even a duplicate). */
const webhook = catchAsync(async (req, res) => {
  const result = await paymentService.processWebhook(req.rawBody, req.headers);
  sendResponse(res, { statusCode: result.outcome === "deferred" ? 202 : 200, message: result.outcome === "deferred" ? "Payment not found yet — will be applied on redelivery" : "Webhook received", data: result });
});

/** SSLCOMMERZ's server-to-server notification (IPN): its own URL, so it never gets mixed up with Stripe's signed webhook. */
const sslcommerzIpn = catchAsync(async (req, res) => {
  const result = await paymentService.processWebhook(req.rawBody, req.headers, "sslcommerz");
  sendResponse(res, { statusCode: 200, message: "IPN received", data: result });
});

/** SSLCOMMERZ sends the browser here (POST) after the hosted page; always ends in a redirect to the website. */
const sslcommerzReturn = catchAsync(async (req, res) => {
  const outcome = ["success", "fail", "cancel"].includes(String(req.query.outcome)) ? String(req.query.outcome) : "fail";
  res.redirect(303, await paymentService.gatewayReturn(req.rawBody, req.headers, outcome));
});

/* ------------------------------------------------------ provider ------------------------------------------------------ */
const earnings = catchAsync(async (req, res) => ok(res, "Earnings retrieved successfully", await earningsService.earnings(req.user.id)));
const payDue = catchAsync(async (req, res) => ok(res, "Due settlement initiated", await earningsService.payDue(req.user.id, body(req))));
const confirmPayDue = catchAsync(async (req, res) => ok(res, "Cash due settled successfully", await earningsService.confirmPayDue(req.user.id, body<{ sessionId: string }>(req).sessionId)));
const transactions = catchAsync(async (req, res) => page(res, "Transactions retrieved successfully", await earningsService.transactions(req.user.id, parseQuery(transactionQuery, req.query))));
const listMethods = catchAsync(async (req, res) => ok(res, "Payout methods retrieved successfully", await payoutMethodService.list(req.user.id)));
const createMethod = catchAsync(async (req, res) => ok(res, "Payout method saved", await payoutMethodService.create(req.user.id, body(req)), 201));
const updateMethod = catchAsync(async (req, res) => ok(res, "Payout method updated", await payoutMethodService.update(req.user.id, id(req), body(req))));
const deleteMethod = catchAsync(async (req, res) => { await payoutMethodService.remove(req.user.id, id(req)); ok(res, "Payout method removed"); });
const listMyPayouts = catchAsync(async (req, res) => page(res, "Payouts retrieved successfully", await payoutService.listMine(req.user.id, parseQuery(providerPayoutQuery, req.query))));
const requestPayout = catchAsync(async (req, res) => ok(res, "Payout requested", await payoutService.request(req.user.id, body(req)), 201));

/* ------------------------------------------------------- admin ------------------------------------------------------- */
const adminPayments = catchAsync(async (req, res) => page(res, "Payments retrieved successfully", await paymentAdminService.list(parseQuery(adminPaymentQuery, req.query))));
const adminPaymentsCsv = catchAsync(async (req, res) => csvResponse(res, "payments.csv", await paymentAdminService.exportCsv(parseQuery(adminPaymentQuery, req.query))));
const adminPayment = catchAsync(async (req, res) => ok(res, "Payment retrieved successfully", await paymentAdminService.get(id(req))));
const adminLedger = catchAsync(async (req, res) => page(res, "Ledger retrieved successfully", await paymentAdminService.ledger(parseQuery(ledgerQuery, req.query))));
const adminIntegrity = catchAsync(async (_req, res) => ok(res, "Ledger integrity checked", await paymentAdminService.integrity()));

const adminRefunds = catchAsync(async (req, res) => page(res, "Refunds retrieved successfully", await refundService.list(parseQuery(adminRefundQuery, req.query))));
const adminRefund = catchAsync(async (req, res) => ok(res, "Refund retrieved successfully", await refundService.get(id(req))));
const approveRefund = catchAsync(async (req, res) => {
  const { note, amount } = body<{ note?: string; amount?: number }>(req);
  const r = await refundService.approve(req.user.id, id(req), note ?? "", amount);
  if (!r.ok) {
    await auditFromRequest(req, { action: "refund.approve_failed", summary: "Refund approval failed at the gateway", entityType: "Refund", entityId: id(req), entityLabel: r.number, metadata: { reason: r.message } });
    throw new AppError(r.message, 502);
  }
  await auditFromRequest(req, { action: "refund.approve", summary: "Approved and processed a refund", entityType: "Refund", entityId: id(req), entityLabel: r.number, before: r.before, after: r.after });
  ok(res, "Refund approved and processed", r.refund);
});
const rejectRefund = catchAsync(async (req, res) => {
  const r = await refundService.reject(req.user.id, id(req), body<{ note: string }>(req).note);
  await auditFromRequest(req, { action: "refund.reject", summary: "Rejected a refund request", entityType: "Refund", entityId: id(req), entityLabel: r.number, before: r.before, after: r.after });
  ok(res, "Refund rejected", r.refund);
});

const listRules = catchAsync(async (req, res) => page(res, "Commission rules retrieved successfully", await commissionService.list(parseQuery(ruleQuery, req.query))));
const commissionReport = catchAsync(async (req, res) => ok(res, "Commission report retrieved successfully", await commissionService.report(parseQuery(reportQuery, req.query))));
const createRule = catchAsync(async (req, res) => {
  const r = await commissionService.create(req.user.id, body(req));
  await auditFromRequest(req, { action: "commission.create", summary: "Created a commission rule", entityType: "CommissionRule", entityId: r.rule.id, entityLabel: `${r.rule.rate}% (${r.rule.scope})`, after: r.after });
  ok(res, "Commission rule created", r.rule, 201);
});
const updateRule = catchAsync(async (req, res) => {
  const r = await commissionService.update(id(req), body(req));
  await auditFromRequest(req, { action: "commission.update", summary: "Updated a commission rule", entityType: "CommissionRule", entityId: id(req), entityLabel: `${r.rule.rate}% (${r.rule.scope})`, before: r.before, after: r.after });
  ok(res, "Commission rule updated", r.rule);
});
const deleteRule = catchAsync(async (req, res) => {
  const r = await commissionService.remove(id(req));
  await auditFromRequest(req, { action: "commission.delete", summary: "Deleted a commission rule", entityType: "CommissionRule", entityId: id(req), entityLabel: `${r.before.rate}% (${r.before.scope})`, before: r.before });
  ok(res, "Commission rule deleted");
});

const adminPayouts = catchAsync(async (req, res) => page(res, "Payouts retrieved successfully", await payoutService.adminList(parseQuery(adminPayoutQuery, req.query))));
const adminPayout = catchAsync(async (req, res) => ok(res, "Payout retrieved successfully", await payoutService.adminGet(id(req))));
const payoutAction = (action: "approve" | "reject" | "mark_paid" | "auto_pay", message: string, summary: string) => catchAsync(async (req, res) => {
  const b = body<{ note?: string; reference?: string }>(req);
  const r = action === "approve" ? await payoutService.approve(req.user.id, id(req), b.note ?? "")
    : action === "reject" ? await payoutService.reject(req.user.id, id(req), b.note ?? "")
    : action === "auto_pay" ? await payoutService.autoPay(req.user.id, id(req))
    : await payoutService.markPaid(req.user.id, id(req), b.reference ?? "");
  await auditFromRequest(req, { action: `payout.${action}`, summary, entityType: "Payout", entityId: id(req), entityLabel: r.number, before: r.before, after: r.after });
  ok(res, message, r.payout);
});

const autoPayBatch = catchAsync(async (req, res) => {
  const r = await payoutService.autoPayBatch(req.user.id);
  await auditFromRequest(req, { action: "payout.auto_pay_batch", summary: `Auto-paid ${r.paidCount} of ${r.total} open payouts`, entityType: "Payout", entityId: "batch", entityLabel: `Batch (${r.paidCount}/${r.total})` });
  ok(res, `Auto-paid ${r.paidCount} of ${r.total} open payouts`, r);
});

const stripeConnectStatus = catchAsync(async (req, res) => ok(res, "Stripe Connect status fetched", await stripeConnectService.getStatus(req.user.id)));
const stripeConnectLink = catchAsync(async (req, res) => ok(res, "Stripe onboarding link created", await stripeConnectService.createOnboardingLink(req.user.id)));
const stripeDashboardLink = catchAsync(async (req, res) => ok(res, "Stripe Express dashboard link created", await stripeConnectService.createDashboardLink(req.user.id)));

export const paymentsController = {
  checkout, sandboxComplete, sslcommerzReturn, sslcommerzIpn, listMine, getMine, listMyRefunds, refundRequest, receipt, webhook,
  earnings, payDue, confirmPayDue, transactions, listMethods, createMethod, updateMethod, deleteMethod, listMyPayouts, requestPayout,
  stripeConnectStatus, stripeConnectLink, stripeDashboardLink,
  adminPayments, adminPaymentsCsv, adminPayment, adminLedger, adminIntegrity, adminRefunds, adminRefund, approveRefund, rejectRefund,
  listRules, commissionReport, createRule, updateRule, deleteRule, adminPayouts, adminPayout,
  approvePayout: payoutAction("approve", "Payout approved", "Approved a payout"),
  rejectPayout: payoutAction("reject", "Payout rejected", "Rejected a payout"),
  markPayoutPaid: payoutAction("mark_paid", "Payout marked as paid", "Marked a payout as paid"),
  autoPayPayout: payoutAction("auto_pay", "Payout auto-paid and settled", "Auto-paid a payout via gateway"),
  autoPayBatch,
};
