import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { subscriptionController as c } from "./subscription.controller.js";
import { subscriptionValidation as v } from "./subscription.validation.js";

/** GET /plans — public price list (active plans). */
export const publicPlansRouter = Router();
publicPlansRouter.get("/", c.plans);

/** /provider/subscription — mounted BEFORE the legacy /provider/:id route. */
export const providerSubscriptionRouter = Router();
providerSubscriptionRouter.use(authMiddleware, authorize("PROVIDER"));
providerSubscriptionRouter.get("/", c.mine);
providerSubscriptionRouter.post("/", validateRequest(v.subscribe), c.subscribe);
providerSubscriptionRouter.post("/cancel", validateRequest(v.cancel), c.cancel);
providerSubscriptionRouter.post("/resume", c.resume);
providerSubscriptionRouter.get("/invoices", c.myInvoices);
providerSubscriptionRouter.delete("/invoices/:id", validateRequest(v.idParam), c.voidMine);

/** Admin — permission module "Payments" (the finance team runs plans and subscription billing). */
export const adminPlansRouter = Router();
adminPlansRouter.use(authMiddleware);
adminPlansRouter.get("/", requirePermission("Payments", "view"), c.adminPlans);
adminPlansRouter.post("/", requirePermission("Payments", "create"), validateRequest(v.createPlan), c.createPlan);
adminPlansRouter.patch("/:id", requirePermission("Payments", "edit"), validateRequest(v.updatePlan), c.updatePlan);

export const adminSubscriptionsRouter = Router();
adminSubscriptionsRouter.use(authMiddleware);
adminSubscriptionsRouter.get("/", requirePermission("Payments", "view"), c.adminSubs);
adminSubscriptionsRouter.patch("/:id", requirePermission("Payments", "edit"), validateRequest(v.change), c.changePlan);
adminSubscriptionsRouter.post("/:id/cancel", requirePermission("Payments", "edit"), validateRequest(v.adminCancel), c.adminCancel);
adminSubscriptionsRouter.post("/:id/reactivate", requirePermission("Payments", "approve"), validateRequest(v.reactivate), c.reactivate);

export const adminSubscriptionInvoicesRouter = Router();
adminSubscriptionInvoicesRouter.use(authMiddleware);
adminSubscriptionInvoicesRouter.get("/", requirePermission("Payments", "view"), c.adminInvoices);
adminSubscriptionInvoicesRouter.post("/:id/mark-paid", requirePermission("Payments", "approve"), validateRequest(v.markPaid), c.markPaid);
adminSubscriptionInvoicesRouter.post("/:id/void", requirePermission("Payments", "approve"), validateRequest(v.voidInv), c.voidInvoice);
