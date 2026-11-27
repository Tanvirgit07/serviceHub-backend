import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { adminAuditController } from "./admin_audit.controller.js";
import { adminAuditValidation as v } from "./admin_audit.validation.js";

const router = Router();
router.use(authMiddleware);

// Audit trail is read-only through the API — there is intentionally no create/update/delete route.
router.get("/", requirePermission("Reports", "view"), adminAuditController.list);
router.get("/export", requirePermission("Reports", "view"), adminAuditController.exportCsv);
router.get("/:id", requirePermission("Reports", "view"), validateRequest(v.idParam), adminAuditController.getById);

export default router;
