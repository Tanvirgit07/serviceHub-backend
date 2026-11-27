import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { reviewsController as c } from "./reviews.controller.js";
import { reviewsValidation as v } from "./reviews.validation.js";

/** GET /services/:id/reviews — public (mounted before maintenance mode and the account checks, like the catalogue). */
export const serviceReviewsRouter = Router();
serviceReviewsRouter.get("/:id/reviews", validateRequest(v.idParam), c.serviceReviews);

/** GET /providers/:id/reviews — public; `id` is a business id or the owner account id. */
export const providerPublicReviewsRouter = Router();
providerPublicReviewsRouter.get("/:id/reviews", validateRequest(v.idParam), c.providerReviews);

/** POST /orders/:id/review (mounted next to the other /orders routes) */
export const orderReviewRouter = Router();
orderReviewRouter.post("/:id/review", authMiddleware, authorize("CUSTOMER"), validateRequest(v.create), c.create);

/** /reviews/:id — the author edits/deletes, the provider of the service replies/reports. */
export const reviewsRouter = Router();
reviewsRouter.use(authMiddleware);
reviewsRouter.patch("/:id", authorize("CUSTOMER"), validateRequest(v.update), c.update);
reviewsRouter.delete("/:id", authorize("CUSTOMER"), validateRequest(v.idParam), c.remove);
reviewsRouter.post("/:id/reply", authorize("PROVIDER"), validateRequest(v.reply), c.saveReply);
reviewsRouter.delete("/:id/reply", authorize("PROVIDER"), validateRequest(v.idParam), c.removeReply);
reviewsRouter.post("/:id/report", authorize("PROVIDER"), validateRequest(v.report), c.report);

/** /me/reviews — mounted before /me. */
export const myReviewsRouter = Router();
myReviewsRouter.use(authMiddleware, authorize("CUSTOMER"));
myReviewsRouter.get("/", c.listMine);
myReviewsRouter.get("/pending", c.listPending);

/** GET /provider/reviews — mounted BEFORE the legacy /provider/:id route. */
export const providerReviewsRouter = Router();
providerReviewsRouter.use(authMiddleware, authorize("PROVIDER"));
providerReviewsRouter.get("/", c.providerList);

/** /admin/reviews — permission module "Reviews": view / edit (hide, dismiss) / approve (publish). */
export const adminReviewsRouter = Router();
adminReviewsRouter.use(authMiddleware);
adminReviewsRouter.get("/", requirePermission("Reviews", "view"), c.adminList);
adminReviewsRouter.get("/:id", requirePermission("Reviews", "view"), validateRequest(v.idParam), c.adminGet);
adminReviewsRouter.patch("/:id/hide", requirePermission("Reviews", "edit"), validateRequest(v.hide), c.hide);
adminReviewsRouter.patch("/:id/show", requirePermission("Reviews", "approve"), validateRequest(v.idParam), c.show);
adminReviewsRouter.patch("/:id/dismiss-report", requirePermission("Reviews", "edit"), validateRequest(v.dismiss), c.dismissReports);
