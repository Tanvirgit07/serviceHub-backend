import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { adminRolesController } from "./admin_roles.controller.js";
import { adminRolesValidation as v } from "./admin_roles.validation.js";

const router = Router();
router.use(authMiddleware);

// Roles & permissions are managed through the "Staff" module of the permission matrix.
router.get("/", requirePermission("Staff", "view"), adminRolesController.list);
router.post("/", requirePermission("Staff", "create"), validateRequest(v.createSchema), adminRolesController.create);
router.get("/:id", requirePermission("Staff", "view"), validateRequest(v.idParam), adminRolesController.getById);
router.patch("/:id", requirePermission("Staff", "edit"), validateRequest(v.updateSchema), adminRolesController.update);
router.delete("/:id", requirePermission("Staff", "delete"), validateRequest(v.idParam), adminRolesController.remove);

export default router;
