import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { serviceRequestsController as c } from "./serviceRequests.controller.js";
import { acceptOfferSchema, createOfferSchema, createServiceRequestSchema, idParamSchema } from "./serviceRequests.validation.js";

export const myServiceRequestsRouter = Router();
myServiceRequestsRouter.use(authMiddleware, authorize("CUSTOMER"));
myServiceRequestsRouter.get("/", c.listMine);
myServiceRequestsRouter.post("/", validateRequest(createServiceRequestSchema), c.create);
myServiceRequestsRouter.post("/:id/cancel", validateRequest(idParamSchema), c.cancelMine);
myServiceRequestsRouter.post("/:id/accept", validateRequest(acceptOfferSchema), c.acceptOffer);

export const providerServiceRequestsRouter = Router();
providerServiceRequestsRouter.use(authMiddleware, authorize("PROVIDER"));
providerServiceRequestsRouter.get("/", c.listForProvider);
providerServiceRequestsRouter.post("/:id/offer", validateRequest(createOfferSchema), c.sendOffer);

export const adminServiceRequestsRouter = Router();
adminServiceRequestsRouter.use(authMiddleware);
adminServiceRequestsRouter.get("/", requirePermission("Orders", "view"), c.listForAdmin);
adminServiceRequestsRouter.delete("/:id", requirePermission("Orders", "delete"), validateRequest(idParamSchema), c.removeByAdmin);
