import { Router, type NextFunction, type Request, type Response } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import { createRateLimiter } from "../../middlewares/rateLimit.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import { documentUpload } from "../../middlewares/upload.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { env } from "../../config/env.js";
import { supportController as c } from "./support.controller.js";
import { supportValidation as v } from "./support.validation.js";

const passThrough = (_q: Request, _r: Response, next: NextFunction) => next();
const limited = (limit: number, windowMs: number) => (env.nodeEnv === "test" ? passThrough : createRateLimiter(limit, windowMs));
const ticketCreateLimit = limited(10, 60 * 60_000);
const writeLimit = limited(60, 60_000);
const uploadLimit = limited(30, 60 * 60_000);

/** /tickets — customers and providers (own tickets only). */
export const ticketsRouter = Router();
ticketsRouter.use(authMiddleware, authorize("CUSTOMER", "PROVIDER"));
ticketsRouter.post("/", ticketCreateLimit, validateRequest(v.createTicket), c.createTicket);
ticketsRouter.post("/attachments", uploadLimit, documentUpload.single("file"), c.uploadAttachment);
ticketsRouter.get("/:id", validateRequest(v.refParam), c.getTicket);
ticketsRouter.post("/:id/messages", writeLimit, validateRequest(v.ticketMessage), c.replyTicket);
ticketsRouter.post("/:id/close", validateRequest(v.closeTicket), c.closeTicket);

export const myTicketsRouter = Router();
myTicketsRouter.get("/", authMiddleware, authorize("CUSTOMER", "PROVIDER"), c.myTickets);

/** POST /orders/:id/dispute */
export const orderDisputeRouter = Router();
orderDisputeRouter.post("/:id/dispute", authMiddleware, authorize("CUSTOMER", "PROVIDER"), ticketCreateLimit, validateRequest(v.openDispute), c.openDispute);

export const myDisputesRouter = Router();
myDisputesRouter.get("/", authMiddleware, authorize("CUSTOMER", "PROVIDER"), c.myDisputes);

/** /disputes/:id — the two parties of the order. */
export const disputesRouter = Router();
disputesRouter.use(authMiddleware, authorize("CUSTOMER", "PROVIDER"));
disputesRouter.get("/:id", validateRequest(v.refParam), c.getDispute);
disputesRouter.post("/:id/messages", writeLimit, validateRequest(v.disputeMessage), c.disputeMessage);
disputesRouter.post("/:id/evidence", uploadLimit, documentUpload.single("file"), validateRequest(v.refParam), c.disputeEvidence);

/** /admin/tickets — permission module "Support". */
export const adminTicketsRouter = Router();
adminTicketsRouter.use(authMiddleware);
adminTicketsRouter.get("/", requirePermission("Support", "view"), c.adminTickets);
adminTicketsRouter.get("/:id", requirePermission("Support", "view"), validateRequest(v.refParam), c.adminTicket);
adminTicketsRouter.patch("/:id/assign", requirePermission("Support", "edit"), validateRequest(v.assign), c.assignTicket);
adminTicketsRouter.patch("/:id/status", requirePermission("Support", "edit"), validateRequest(v.status), c.ticketStatus);
adminTicketsRouter.patch("/:id/priority", requirePermission("Support", "edit"), validateRequest(v.priority), c.ticketPriority);
adminTicketsRouter.post("/:id/reply", requirePermission("Support", "edit"), validateRequest(v.staffReply), c.staffReply);

export const adminCannedRouter = Router();
adminCannedRouter.use(authMiddleware);
adminCannedRouter.get("/", requirePermission("Support", "view"), c.cannedList);
adminCannedRouter.post("/", requirePermission("Support", "edit"), validateRequest(v.canned), c.cannedCreate);
adminCannedRouter.patch("/:id", requirePermission("Support", "edit"), validateRequest(v.cannedUpdate), c.cannedUpdate);
adminCannedRouter.delete("/:id", requirePermission("Support", "delete"), validateRequest(v.idParam), c.cannedDelete);

/** /admin/disputes — permission module "Disputes" (resolve needs `approve`, it can move money). */
export const adminDisputesRouter = Router();
adminDisputesRouter.use(authMiddleware);
adminDisputesRouter.get("/", requirePermission("Disputes", "view"), c.adminDisputes);
adminDisputesRouter.get("/:id", requirePermission("Disputes", "view"), validateRequest(v.refParam), c.adminDispute);
adminDisputesRouter.patch("/:id/assign", requirePermission("Disputes", "edit"), validateRequest(v.assign), c.disputeAssign);
adminDisputesRouter.patch("/:id/priority", requirePermission("Disputes", "edit"), validateRequest(v.priority), c.disputePriority);
adminDisputesRouter.post("/:id/messages", requirePermission("Disputes", "edit"), validateRequest(v.adminDisputeMessage), c.adminDisputeMessage);
adminDisputesRouter.post("/:id/escalate", requirePermission("Disputes", "edit"), validateRequest(v.escalate), c.disputeEscalate);
adminDisputesRouter.post("/:id/resolve", requirePermission("Disputes", "approve"), validateRequest(v.resolve), c.disputeResolve);
