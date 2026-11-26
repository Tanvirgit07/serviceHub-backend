import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { adminCustomersController } from "./admin_customers.controller.js";
import { adminCustomersValidation as v } from "./admin_customers.validation.js";

const router = Router();
router.use(authMiddleware);

router.get("/", requirePermission("Customers", "view"), adminCustomersController.list);
router.get("/export", requirePermission("Customers", "view"), adminCustomersController.exportCsv);
router.patch("/bulk-status", requirePermission("Customers", "edit"), validateRequest(v.bulkStatusSchema), adminCustomersController.bulkSetStatus);
router.get("/:id", requirePermission("Customers", "view"), validateRequest(v.idParam), adminCustomersController.getById);
router.patch("/:id/status", requirePermission("Customers", "edit"), validateRequest(v.statusSchema), adminCustomersController.setStatus);
router.delete("/:id", requirePermission("Customers", "delete"), validateRequest(v.deleteSchema), adminCustomersController.remove);

export default router;
