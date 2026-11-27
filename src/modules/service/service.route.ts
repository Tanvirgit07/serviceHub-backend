import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import optionalAuth from "../../middlewares/optionalAuth.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import { serviceImageUpload } from "../../middlewares/upload.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { serviceController as c } from "./service.controller.js";
import { MAX_IMAGES, serviceValidation as v } from "./service.validation.js";

/** Legacy provider/public routes under /service — kept working for the first provider UI. */
const serviceRouter = Router();
serviceRouter.post("/create-service", authMiddleware, authorize("PROVIDER"), validateRequest(v.createService), c.createService);
serviceRouter.get("/my-services", authMiddleware, authorize("PROVIDER"), c.getMyservices);
serviceRouter.get("/service-details/:id", optionalAuth, validateRequest(v.idParam), c.getServiceDetails);
serviceRouter.patch("/update-service/:id", authMiddleware, authorize("PROVIDER"), validateRequest(v.updateService), c.updateService);
serviceRouter.delete("/delete-service/:id", authMiddleware, authorize("PROVIDER"), validateRequest(v.idParam), c.deleteService);
serviceRouter.get("/all-services", c.getAllServices);
export default serviceRouter;

/** GET /services — the website catalogue (public, only published services of verified businesses). */
export const publicServicesRouter = Router();
publicServicesRouter.get("/", c.listPublic);
publicServicesRouter.get("/:id", optionalAuth, validateRequest(v.idParam), c.getPublic); // optional login: the owner's own visits are not counted as views

/** /provider/services — mounted BEFORE the legacy /provider/:id route. */
export const providerServicesRouter = Router();
providerServicesRouter.use(authMiddleware, authorize("PROVIDER"));
providerServicesRouter.get("/", c.listOwn);
providerServicesRouter.post("/", validateRequest(v.createService), c.createService);
providerServicesRouter.get("/:id", validateRequest(v.idParam), c.getOwn);
providerServicesRouter.patch("/:id", validateRequest(v.updateService), c.updateService);
providerServicesRouter.delete("/:id", validateRequest(v.idParam), c.deleteService);
providerServicesRouter.post("/:id/submit", validateRequest(v.idParam), c.submitService);
providerServicesRouter.patch("/:id/availability", validateRequest(v.availability), c.setAvailability);
providerServicesRouter.post("/:id/images", validateRequest(v.idParam), serviceImageUpload.array("images", MAX_IMAGES), c.addImages);
providerServicesRouter.put("/:id/images/order", validateRequest(v.reorderImages), c.reorderImages);
providerServicesRouter.delete("/:id/images/:imageId", validateRequest(v.imageParams), c.removeImage);

/** /me/favorites — customers only. */
export const favoritesRouter = Router();
favoritesRouter.use(authMiddleware, authorize("CUSTOMER"));
favoritesRouter.get("/", c.listFavorites);
favoritesRouter.get("/ids", c.favoriteIds);
favoritesRouter.post("/:serviceId", validateRequest(v.favoriteParam), c.addFavorite);
favoritesRouter.delete("/:serviceId", validateRequest(v.favoriteParam), c.removeFavorite);

/** /admin/services — permission module "Services". */
export const adminServicesRouter = Router();
adminServicesRouter.use(authMiddleware);
adminServicesRouter.get("/", requirePermission("Services", "view"), c.adminList);
adminServicesRouter.get("/:id", requirePermission("Services", "view"), validateRequest(v.idParam), c.adminGet);
adminServicesRouter.get("/:id/notes", requirePermission("Services", "view"), validateRequest(v.idParam), c.listNotes);
adminServicesRouter.post("/:id/notes", requirePermission("Services", "edit"), validateRequest(v.noteBody), c.addNote);
adminServicesRouter.post("/:id/approve", requirePermission("Services", "approve"), validateRequest(v.decisionOptional), c.approve);
adminServicesRouter.post("/:id/reject", requirePermission("Services", "approve"), validateRequest(v.decisionRequired), c.reject);
adminServicesRouter.post("/:id/request-changes", requirePermission("Services", "approve"), validateRequest(v.decisionRequired), c.requestChanges);
adminServicesRouter.post("/:id/suspend", requirePermission("Services", "approve"), validateRequest(v.decisionRequired), c.suspend);
adminServicesRouter.post("/:id/unpublish", requirePermission("Services", "approve"), validateRequest(v.decisionOptional), c.unpublish);
adminServicesRouter.post("/:id/reinstate", requirePermission("Services", "approve"), validateRequest(v.decisionOptional), c.reinstate);
adminServicesRouter.post("/:id/feature", requirePermission("Services", "approve"), validateRequest(v.feature), c.feature);

/** /admin/moderation/queue */
export const adminModerationRouter = Router();
adminModerationRouter.use(authMiddleware);
adminModerationRouter.get("/queue", requirePermission("Services", "view"), c.queue);
