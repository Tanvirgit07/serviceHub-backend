import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { jobsController as c } from "./jobs.controller.js";
import { jobsValidation as v } from "./jobs.validation.js";

/** Public /jobs */
export const publicJobsRouter = Router();
publicJobsRouter.get("/", c.listPublic);
publicJobsRouter.get("/:id", validateRequest(v.idParam), c.getPublic);
publicJobsRouter.post("/:id/apply", validateRequest(v.applyJobSchema), c.apply);

/** Provider /provider/jobs */
export const providerJobsRouter = Router();
providerJobsRouter.use(authMiddleware, authorize("PROVIDER"));
providerJobsRouter.get("/", c.listProvider);
providerJobsRouter.post("/", validateRequest(v.createJobSchema), c.createProvider);
providerJobsRouter.patch("/applications/:appId", validateRequest(v.decideApplicationSchema), c.decideApplication);
providerJobsRouter.get("/:id/applications", validateRequest(v.idParam), c.listApplications);
providerJobsRouter.patch("/:id", validateRequest(v.updateJobSchema), c.updateProvider);
providerJobsRouter.delete("/:id", validateRequest(v.idParam), c.deleteProvider);

/** Admin /admin/jobs */
export const adminJobsRouter = Router();
adminJobsRouter.use(authMiddleware);
adminJobsRouter.get("/", requirePermission("Businesses", "view"), c.listAdmin);
adminJobsRouter.patch("/:id/moderate", requirePermission("Businesses", "approve"), validateRequest(v.moderateJobSchema), c.moderateAdmin);
