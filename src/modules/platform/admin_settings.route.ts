import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import { settingsController } from "./admin_settings.controller.js";

export const adminSettingsRouter = Router();
adminSettingsRouter.use(authMiddleware);
adminSettingsRouter.get("/", requirePermission("Settings", "view"), settingsController.getAll);
adminSettingsRouter.patch("/:group", requirePermission("Settings", "edit"), settingsController.update);

export const publicPlatformRouter = Router();
publicPlatformRouter.get("/", settingsController.publicPlatform);
