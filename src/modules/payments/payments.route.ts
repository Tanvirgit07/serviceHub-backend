import type { NextFunction, Request, Response } from "express";
import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import { createRateLimiter } from "../../middlewares/rateLimit.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { paymentsController as c } from "./payments.controller.js";
import { paymentsValidation as v } from "./payments.validation.js";

/**
 * POST /payments/webhook — server-to-server, so it is mounted BEFORE maintenance mode, the account checks and authentication:
 * a payment the customer already made must still be recorded while the site is in maintenance, and the gateway has no login.
 * Its only credential is the HMAC signature (payment.service.ts → gateway.verifyWebhook).
 */
export const paymentWebhookRouter = Router();
paymentWebhookRouter.post("/", createRateLimiter(600, 60_000), c.webhook);

/** POST /payments/sslcommerz/return — the browser coming back from SSLCOMMERZ's hosted page (public, like the webhook; it only ever redirects). */
export const sslcommerzReturnRouter = Router();
sslcommerzReturnRouter.post("/return", createRateLimiter(600, 60_000), c.sslcommerzReturn);
/** POST /payments/sslcommerz/ipn — SSLCOMMERZ's server-to-server notification; re-validated against SSLCOMMERZ before anything is booked. */
sslcommerzReturnRouter.post("/ipn", createRateLimiter(600, 60_000), c.sslcommerzIpn);

/** /payments — checkout, the sandbox hosted-page helper and receipts. */
export const paymentsRouter = Router();
paymentsRouter.use(authMiddleware);
paymentsRouter.post("/checkout", authorize("CUSTOMER"), validateRequest(v.checkout), c.checkout);
paymentsRouter.post("/sandbox/complete", authorize("CUSTOMER"), validateRequest(v.sandboxComplete), c.sandboxComplete);
/** the owner (customer) or an administrator with Payments → view */
const ownerOrFinance = (req: Request, res: Response, next: NextFunction) => (req.user.role === "ADMIN" ? requirePermission("Payments", "view")(req, res, next) : next());
paymentsRouter.get("/:id/receipt", authorize("CUSTOMER", "ADMIN"), ownerOrFinance, validateRequest(v.idParam), c.receipt);

/** POST /orders/:id/refund-request (mounted next to the other /orders routes) */
export const orderRefundRouter = Router();
orderRefundRouter.post("/:id/refund-request", authMiddleware, authorize("CUSTOMER"), validateRequest(v.refundRequest), c.refundRequest);

/** /me/payments and /me/refunds — mounted before /me */
export const myPaymentsRouter = Router();
myPaymentsRouter.use(authMiddleware, authorize("CUSTOMER"));
myPaymentsRouter.get("/", c.listMine);
myPaymentsRouter.get("/:id", validateRequest(v.idParam), c.getMine);
export const myRefundsRouter = Router();
myRefundsRouter.use(authMiddleware, authorize("CUSTOMER"));
myRefundsRouter.get("/", c.listMyRefunds);

/** /provider/earnings, /transactions, /payout-methods, /payouts — mounted BEFORE the legacy /provider/:id route */
export const providerEarningsRouter = Router();
providerEarningsRouter.use(authMiddleware, authorize("PROVIDER"));
providerEarningsRouter.get("/", c.earnings);
providerEarningsRouter.post("/pay-due", validateRequest(v.payDue), c.payDue);
providerEarningsRouter.post("/pay-due/confirm", validateRequest(v.confirmPayDue), c.confirmPayDue);
export const providerTransactionsRouter = Router();
providerTransactionsRouter.use(authMiddleware, authorize("PROVIDER"));
providerTransactionsRouter.get("/", c.transactions);
export const providerPayoutMethodsRouter = Router();
providerPayoutMethodsRouter.use(authMiddleware, authorize("PROVIDER"));
providerPayoutMethodsRouter.get("/stripe/status", c.stripeConnectStatus);
providerPayoutMethodsRouter.post("/stripe/connect", c.stripeConnectLink);
providerPayoutMethodsRouter.post("/stripe/dashboard", c.stripeDashboardLink);
providerPayoutMethodsRouter.get("/", c.listMethods);
providerPayoutMethodsRouter.post("/", validateRequest(v.createMethod), c.createMethod);
providerPayoutMethodsRouter.patch("/:id", validateRequest(v.updateMethod), c.updateMethod);
providerPayoutMethodsRouter.delete("/:id", validateRequest(v.idParam), c.deleteMethod);
export const providerPayoutsRouter = Router();
providerPayoutsRouter.use(authMiddleware, authorize("PROVIDER"));
providerPayoutsRouter.get("/", c.listMyPayouts);
providerPayoutsRouter.post("/", validateRequest(v.requestPayout), c.requestPayout);

/** /admin/payments — permission module "Payments" */
export const adminPaymentsRouter = Router();
adminPaymentsRouter.use(authMiddleware);
adminPaymentsRouter.get("/", requirePermission("Payments", "view"), c.adminPayments);
adminPaymentsRouter.get("/export", requirePermission("Payments", "view"), c.adminPaymentsCsv);
adminPaymentsRouter.get("/:id", requirePermission("Payments", "view"), validateRequest(v.idParam), c.adminPayment);

export const adminRefundsRouter = Router();
adminRefundsRouter.use(authMiddleware);
adminRefundsRouter.get("/", requirePermission("Payments", "view"), c.adminRefunds);
adminRefundsRouter.get("/:id", requirePermission("Payments", "view"), validateRequest(v.idParam), c.adminRefund);
adminRefundsRouter.post("/:id/approve", requirePermission("Payments", "approve"), validateRequest(v.approveRefund), c.approveRefund);
adminRefundsRouter.post("/:id/reject", requirePermission("Payments", "approve"), validateRequest(v.rejectRefund), c.rejectRefund);

export const adminCommissionsRouter = Router();
adminCommissionsRouter.use(authMiddleware);
adminCommissionsRouter.get("/", requirePermission("Payments", "view"), c.listRules);
adminCommissionsRouter.get("/report", requirePermission("Payments", "view"), c.commissionReport);
adminCommissionsRouter.post("/", requirePermission("Payments", "create"), validateRequest(v.createRule), c.createRule);
adminCommissionsRouter.patch("/:id", requirePermission("Payments", "edit"), validateRequest(v.updateRule), c.updateRule);
adminCommissionsRouter.delete("/:id", requirePermission("Payments", "delete"), validateRequest(v.idParam), c.deleteRule);

export const adminPayoutsRouter = Router();
adminPayoutsRouter.use(authMiddleware);
adminPayoutsRouter.get("/", requirePermission("Payments", "view"), c.adminPayouts);
adminPayoutsRouter.post("/auto-pay-batch", requirePermission("Payments", "approve"), c.autoPayBatch);
adminPayoutsRouter.get("/:id", requirePermission("Payments", "view"), validateRequest(v.idParam), c.adminPayout);
adminPayoutsRouter.post("/:id/approve", requirePermission("Payments", "approve"), validateRequest(v.payoutDecision), c.approvePayout);
adminPayoutsRouter.post("/:id/reject", requirePermission("Payments", "approve"), validateRequest(v.rejectPayout), c.rejectPayout);
adminPayoutsRouter.post("/:id/mark-paid", requirePermission("Payments", "approve"), validateRequest(v.markPaid), c.markPayoutPaid);
adminPayoutsRouter.post("/:id/auto-pay", requirePermission("Payments", "approve"), validateRequest(v.idParam), c.autoPayPayout);

export const adminLedgerRouter = Router();
adminLedgerRouter.use(authMiddleware);
adminLedgerRouter.get("/", requirePermission("Payments", "view"), c.adminLedger);
adminLedgerRouter.get("/integrity", requirePermission("Payments", "view"), c.adminIntegrity);
