import { Router } from "express";
import { z } from "zod";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { staffPortalController as c } from "./staff_portal.controller.js";

const idParam = z.object({ params: z.object({ id: z.string().uuid("Invalid order id") }) });
const completeSchema = z.object({
  params: idParam.shape.params,
  body: z.object({ code: z.string().trim().regex(/^\d{4}$/, "Completion code must be 4 digits").optional() }).default({}),
});

export const staffPortalRouter = Router();
staffPortalRouter.use(authMiddleware, authorize("STAFF"));
staffPortalRouter.get("/me", c.getMe);
staffPortalRouter.get("/orders", c.listOrders);
staffPortalRouter.get("/orders/:id", validateRequest(idParam), c.getOrder);
staffPortalRouter.post("/orders/:id/start", validateRequest(idParam), c.startOrder);
staffPortalRouter.post("/orders/:id/complete", validateRequest(completeSchema), c.completeOrder);
staffPortalRouter.get("/earnings", c.getEarnings);
