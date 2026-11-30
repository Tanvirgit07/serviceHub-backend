import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import upload, { documentUpload } from "../../middlewares/upload.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { businessController as c } from "./business.controller.js";
import { businessValidation as v } from "./business.validation.js";

/** /provider/business — mounted BEFORE the legacy /provider/:id route. */
export const providerBusinessRouter = Router();
providerBusinessRouter.use(authMiddleware, authorize("PROVIDER"));
providerBusinessRouter.get("/", c.getProfile);
providerBusinessRouter.put("/", validateRequest(v.profileUpdate), c.saveProfile);
providerBusinessRouter.post("/logo", upload.single("image"), c.uploadLogo);
providerBusinessRouter.post("/cover", upload.single("image"), c.uploadCover);
providerBusinessRouter.get("/settings", c.getSettings);
providerBusinessRouter.put("/settings", validateRequest(v.settingsUpdate), c.saveSettings);
providerBusinessRouter.post("/documents", documentUpload.single("file"), validateRequest(v.documentUpload), c.addDocument);
providerBusinessRouter.delete("/documents/:id", validateRequest(v.idParam), c.removeDocument);

/** /provider/staff */
export const providerStaffRouter = Router();
providerStaffRouter.use(authMiddleware, authorize("PROVIDER"));
providerStaffRouter.get("/payroll/summary", c.getPayrollSummary);
providerStaffRouter.get("/", c.listStaff);
providerStaffRouter.post("/", validateRequest(v.staffCreate), c.createStaff);
providerStaffRouter.post("/:id/invite", validateRequest(v.idParam), c.sendStaffInvite);
providerStaffRouter.get("/:id/ledger", validateRequest(v.idParam), c.getStaffLedger);
providerStaffRouter.post("/:id/payout", validateRequest(v.staffPayout), c.recordStaffPayout);
providerStaffRouter.patch("/:id", validateRequest(v.staffUpdate), c.updateStaff);
providerStaffRouter.delete("/:id", validateRequest(v.idParam), c.deleteStaff);

/** GET /providers/:id — verified businesses only, no login. */
export const publicProvidersRouter = Router();
publicProvidersRouter.get("/:id", validateRequest(v.idParam), c.publicProfile);

/** /admin/businesses — permission module "Businesses". */
export const adminBusinessesRouter = Router();
adminBusinessesRouter.use(authMiddleware);
adminBusinessesRouter.get("/", requirePermission("Businesses", "view"), c.list);
adminBusinessesRouter.get("/:id", requirePermission("Businesses", "view"), validateRequest(v.idParam), c.get);
adminBusinessesRouter.post("/:id/verify", requirePermission("Businesses", "approve"), validateRequest(v.decisionNoteOptional), c.verify);
adminBusinessesRouter.post("/:id/reactivate", requirePermission("Businesses", "approve"), validateRequest(v.decisionNoteOptional), c.reactivate);
adminBusinessesRouter.post("/:id/reject", requirePermission("Businesses", "approve"), validateRequest(v.decisionNoteRequired), c.reject);
adminBusinessesRouter.post("/:id/suspend", requirePermission("Businesses", "approve"), validateRequest(v.decisionNoteRequired), c.suspend);
adminBusinessesRouter.get("/:id/notes", requirePermission("Businesses", "view"), validateRequest(v.idParam), c.getNote);
adminBusinessesRouter.put("/:id/notes", requirePermission("Businesses", "edit"), validateRequest(v.notesUpdate), c.saveNote);

/** /admin/verifications?status= */
export const adminVerificationsRouter = Router();
adminVerificationsRouter.use(authMiddleware);
adminVerificationsRouter.get("/", requirePermission("Businesses", "view"), c.verifications);
