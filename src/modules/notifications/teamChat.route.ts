import { Router } from "express";
import { z } from "zod";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { chatMediaUpload } from "../../middlewares/upload.middleware.js";
import { teamChatController } from "./teamChat.controller.js";

const staffIdParam = z.object({ params: z.object({ staffId: z.string().uuid("Invalid staff id") }) });
const sendBody = z.object({ body: z.object({ body: z.string().trim().min(1, "Message is required").max(2000) }).strict() });
const sendToStaffSchema = z.object({ params: staffIdParam.shape.params, body: sendBody.shape.body });

const providerTeamChatRouter = Router();
providerTeamChatRouter.use(authMiddleware, authorize("PROVIDER"));
providerTeamChatRouter.get("/", teamChatController.providerList);
providerTeamChatRouter.get("/:staffId/messages", validateRequest(staffIdParam), teamChatController.providerMessages);
providerTeamChatRouter.post("/:staffId/messages", validateRequest(sendToStaffSchema), teamChatController.providerSend);
providerTeamChatRouter.patch("/:staffId/read", validateRequest(staffIdParam), teamChatController.providerMarkRead);

const staffTeamChatRouter = Router();
staffTeamChatRouter.use(authMiddleware, authorize("STAFF"));
staffTeamChatRouter.get("/", teamChatController.staffThread);
staffTeamChatRouter.get("/messages", teamChatController.staffMessages);
staffTeamChatRouter.post("/messages", validateRequest(sendBody), teamChatController.staffSend);
staffTeamChatRouter.patch("/read", teamChatController.staffMarkRead);

const teamChatUploadRouter = Router();
teamChatUploadRouter.use(authMiddleware, authorize("PROVIDER", "STAFF"));
teamChatUploadRouter.post("/", chatMediaUpload.single("file"), teamChatController.uploadMedia);

export { providerTeamChatRouter, staffTeamChatRouter, teamChatUploadRouter };
