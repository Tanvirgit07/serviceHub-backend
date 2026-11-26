import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { adminProvidersController } from "./admin_providers.controller.js";
import { adminProvidersValidation as v } from "./admin_providers.validation.js";

const router = Router();
router.use(authMiddleware);

router.get("/", requirePermission("Providers", "view"), adminProvidersController.list);
router.get("/:id", requirePermission("Providers", "view"), validateRequest(v.idParam), adminProvidersController.getById);
router.patch("/:id/status", requirePermission("Providers", "edit"), validateRequest(v.statusSchema), adminProvidersController.setStatus);

export default router;
