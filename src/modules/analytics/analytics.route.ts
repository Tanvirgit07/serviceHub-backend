import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { analyticsController as c } from "./analytics.controller.js";
import { analyticsValidation as v, reportParam } from "./analytics.validation.js";

/** /provider/customers — the provider's own customers (mounted BEFORE the legacy /provider/:id route). */
export const providerCustomersRouter = Router();
providerCustomersRouter.use(authMiddleware, authorize("PROVIDER"));
providerCustomersRouter.get("/", c.customers);
providerCustomersRouter.get("/:customerId", validateRequest(v.customerParam), c.customer);

/** /provider/crm */
export const providerCrmRouter = Router();
providerCrmRouter.use(authMiddleware, authorize("PROVIDER"));
providerCrmRouter.get("/segments", c.segments);
providerCrmRouter.get("/follow-ups", c.dueFollowUps);
providerCrmRouter.patch("/follow-ups/:id", validateRequest(v.followUpPatch), c.updateFollowUp);
providerCrmRouter.delete("/follow-ups/:id", validateRequest(v.idParam), c.deleteFollowUp);
providerCrmRouter.delete("/notes/:id", validateRequest(v.idParam), c.deleteNote);
providerCrmRouter.get("/:customerId/notes", validateRequest(v.customerParam), c.notes);
providerCrmRouter.post("/:customerId/notes", validateRequest(v.noteBody), c.addNote);
providerCrmRouter.get("/:customerId/follow-ups", validateRequest(v.customerParam), c.followUps);
providerCrmRouter.post("/:customerId/follow-ups", validateRequest(v.followUpBody), c.addFollowUp);
providerCrmRouter.put("/:customerId/tags", validateRequest(v.tags), c.setTags);

/** GET /provider/analytics?range= */
export const providerAnalyticsRouter = Router();
providerAnalyticsRouter.get("/", authMiddleware, authorize("PROVIDER"), c.analytics);

/** GET /admin/overview — any admin (finance figures only for people with Payments access). */
export const adminOverviewRouter = Router();
adminOverviewRouter.get("/", authMiddleware, authorize("ADMIN"), c.overview);

/** GET /admin/reports/:type?range=&format=csv — permission module "Reports". */
export const adminReportsRouter = Router();
adminReportsRouter.get("/:type", authMiddleware, requirePermission("Reports", "view"), validateRequest(reportParam), c.report);
