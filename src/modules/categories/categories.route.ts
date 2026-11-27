import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import upload from "../../middlewares/upload.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { categoriesController as c } from "./categories.controller.js";
import { categoriesValidation as v } from "./categories.validation.js";

/** GET /categories, GET /categories/:slug — no login, active categories only. */
export const publicCategoriesRouter = Router();
publicCategoriesRouter.get("/", c.listPublic);
publicCategoriesRouter.get("/:slug", validateRequest(v.slugParam), c.getPublic);

/** /admin/categories — permission module "Services". */
export const adminCategoriesRouter = Router();
adminCategoriesRouter.use(authMiddleware);
adminCategoriesRouter.get("/", requirePermission("Services", "view"), c.list);
adminCategoriesRouter.post("/", requirePermission("Services", "create"), validateRequest(v.createSchema), c.create);
adminCategoriesRouter.patch("/reorder", requirePermission("Services", "edit"), validateRequest(v.reorderSchema), c.reorder);
adminCategoriesRouter.post("/image", requirePermission("Services", "create"), upload.single("image"), c.uploadImage);
adminCategoriesRouter.get("/:id", requirePermission("Services", "view"), validateRequest(v.idParam), c.get);
adminCategoriesRouter.patch("/:id", requirePermission("Services", "edit"), validateRequest(v.updateSchema), c.update);
adminCategoriesRouter.patch("/:id/status", requirePermission("Services", "edit"), validateRequest(v.statusSchema), c.setStatus);
adminCategoriesRouter.delete("/:id", requirePermission("Services", "delete"), validateRequest(v.idParam), c.remove);
adminCategoriesRouter.post("/:id/subcategories", requirePermission("Services", "edit"), validateRequest(v.subCreate), c.addSub);
adminCategoriesRouter.patch("/:id/subcategories/:subId", requirePermission("Services", "edit"), validateRequest(v.subUpdate), c.renameSub);
adminCategoriesRouter.delete("/:id/subcategories/:subId", requirePermission("Services", "edit"), validateRequest(v.subParams), c.removeSub);

/** /admin/category-requests */
export const adminCategoryRequestsRouter = Router();
adminCategoryRequestsRouter.use(authMiddleware);
adminCategoryRequestsRouter.get("/", requirePermission("Services", "view"), c.listRequests);
adminCategoryRequestsRouter.patch("/:id", requirePermission("Services", "approve"), validateRequest(v.requestReview), c.reviewRequest);

/** /provider/categories — mounted BEFORE the legacy /provider/:id route. */
export const providerCategoriesRouter = Router();
providerCategoriesRouter.use(authMiddleware, authorize("PROVIDER"));
providerCategoriesRouter.get("/", c.providerList);
providerCategoriesRouter.post("/image", upload.single("image"), c.uploadImage);
providerCategoriesRouter.patch("/:id/toggle", validateRequest(v.toggleSchema), c.providerToggle);

/** /provider/category-requests */
export const providerCategoryRequestsRouter = Router();
providerCategoryRequestsRouter.use(authMiddleware, authorize("PROVIDER"));
providerCategoryRequestsRouter.get("/", c.providerListRequests);
providerCategoryRequestsRouter.post("/", validateRequest(v.requestCreate), c.providerCreateRequest);
