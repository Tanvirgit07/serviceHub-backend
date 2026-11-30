import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { bookingController as c } from "./booking.controller.js";
import { bookingValidation as v } from "./booking.validation.js";

/** GET /services/:id/slots — public (mounted next to the public catalogue, before maintenance mode and the account checks). */
export const serviceSlotsRouter = Router();
serviceSlotsRouter.get("/:id/slots", validateRequest(v.idParam), c.slots);

/** /orders — customer booking + the provider's decisions on one order. */
export const ordersRouter = Router();
ordersRouter.use(authMiddleware);
ordersRouter.post("/", authorize("CUSTOMER"), validateRequest(v.createOrder), c.create);
ordersRouter.post("/:id/cancel", authorize("CUSTOMER", "PROVIDER"), validateRequest(v.cancelOptional), c.cancel);
ordersRouter.post("/:id/reschedule", authorize("CUSTOMER"), validateRequest(v.reschedule), c.reschedule);
ordersRouter.post("/:id/accept", authorize("PROVIDER"), validateRequest(v.acceptOrder), c.accept);
ordersRouter.post("/:id/decline", authorize("PROVIDER"), validateRequest(v.cancelRequired), c.decline);
ordersRouter.post("/:id/start", authorize("PROVIDER"), validateRequest(v.idParam), c.start);
ordersRouter.post("/:id/complete", authorize("PROVIDER"), validateRequest(v.complete), c.complete);
ordersRouter.post("/:id/no-show", authorize("PROVIDER"), validateRequest(v.idParam), c.noShow);

/** /me/orders — the signed-in customer's own orders (mounted before /me). */
export const myOrdersRouter = Router();
myOrdersRouter.use(authMiddleware, authorize("CUSTOMER"));
myOrdersRouter.get("/", c.listMine);
myOrdersRouter.get("/:id", validateRequest(v.idParam), c.getMine);

/** /provider/orders, /provider/reschedules, /provider/calendar — mounted BEFORE the legacy /provider/:id route. */
export const providerOrdersRouter = Router();
providerOrdersRouter.use(authMiddleware, authorize("PROVIDER"));
providerOrdersRouter.get("/", c.providerList);
providerOrdersRouter.get("/:id", validateRequest(v.idParam), c.providerGet);
providerOrdersRouter.post("/:id/assign-staff", validateRequest(v.assignStaff), c.assignStaff);

export const providerReschedulesRouter = Router();
providerReschedulesRouter.use(authMiddleware, authorize("PROVIDER"));
providerReschedulesRouter.post("/:id/approve", validateRequest(v.rescheduleDecision), c.approveReschedule);
providerReschedulesRouter.post("/:id/reject", validateRequest(v.rescheduleDecision), c.rejectReschedule);

export const providerCalendarRouter = Router();
providerCalendarRouter.use(authMiddleware, authorize("PROVIDER"));
providerCalendarRouter.get("/", c.providerCalendar);
providerCalendarRouter.get("/availability", c.getAvailability);
providerCalendarRouter.put("/availability", validateRequest(v.saveAvailability), c.saveAvailability);
providerCalendarRouter.post("/blocked-dates", validateRequest(v.addBlockedDate), c.addBlockedDate);
providerCalendarRouter.delete("/blocked-dates/:id", validateRequest(v.idParam), c.removeBlockedDate);

/** /admin/orders — permission module "Orders". */
export const adminOrdersRouter = Router();
adminOrdersRouter.use(authMiddleware);
adminOrdersRouter.get("/", requirePermission("Orders", "view"), c.adminList);
adminOrdersRouter.get("/:id", requirePermission("Orders", "view"), validateRequest(v.idParam), c.adminGet);
adminOrdersRouter.post("/:id/cancel", requirePermission("Orders", "edit"), validateRequest(v.cancelRequired), c.adminCancel);
adminOrdersRouter.post("/:id/note", requirePermission("Orders", "edit"), validateRequest(v.note), c.adminNote);

/** /admin/bookings/calendar */
export const adminBookingsRouter = Router();
adminBookingsRouter.use(authMiddleware);
adminBookingsRouter.get("/calendar", requirePermission("Orders", "view"), c.adminCalendar);
