import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { adminStaffController } from "./admin_staff.controller.js";
import { adminStaffValidation as v } from "./admin_staff.validation.js";

const router = Router();
router.use(authMiddleware);

router.get("/", requirePermission("Staff", "view"), adminStaffController.list);
router.post("/", requirePermission("Staff", "create"), validateRequest(v.createSchema), adminStaffController.create);
router.get("/:id", requirePermission("Staff", "view"), validateRequest(v.idParam), adminStaffController.getById);
router.patch("/:id", requirePermission("Staff", "edit"), validateRequest(v.updateSchema), adminStaffController.update);
router.post("/:id/resend-invite", requirePermission("Staff", "edit"), validateRequest(v.idParam), adminStaffController.resendInvite);
router.delete("/:id", requirePermission("Staff", "delete"), validateRequest(v.idParam), adminStaffController.remove);

export default router;
