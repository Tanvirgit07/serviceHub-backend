import { Router } from "express";
import authMiddleware from "../../middlewares/auth.middleware.js";
import authorize from "../../middlewares/authorize.middleware.js";
import requirePermission from "../../middlewares/requirePermission.middleware.js";
import { createRateLimiter } from "../../middlewares/rateLimit.middleware.js";
import validateRequest from "../../middlewares/validateRequest.js";
import { env } from "../../config/env.js";
import { chatMediaUpload } from "../../middlewares/upload.middleware.js";
import { notificationsController as c } from "./notifications.controller.js";
import { notificationsValidation as v } from "./notifications.validation.js";

const skipInTests = <T extends ReturnType<typeof createRateLimiter>>(limiter: T) => (env.nodeEnv === "test" ? ((_q, _r, next) => next()) as T : limiter);
const sendLimiter = skipInTests(createRateLimiter(40, 60_000));

/** /me/notifications — every signed-in role (customer, provider, admin). Mounted before /me. */
export const myNotificationsRouter = Router();
myNotificationsRouter.use(authMiddleware);
myNotificationsRouter.get("/", c.list);
myNotificationsRouter.get("/unread-count", c.unread);
myNotificationsRouter.patch("/read-all", c.readAll);
myNotificationsRouter.patch("/:id/read", validateRequest(v.idParam), c.readOne);
myNotificationsRouter.delete("/:id", validateRequest(v.idParam), c.removeOne);

/** GET /me/stream (SSE). Mounted before /me. */
export const streamRouter = Router();
streamRouter.get("/", authMiddleware, c.stream);

/** /conversations — customers and providers. */
export const conversationsRouter = Router();
conversationsRouter.use(authMiddleware, authorize("CUSTOMER", "PROVIDER"));
conversationsRouter.get("/", c.conversations);
conversationsRouter.post("/", sendLimiter, validateRequest(v.startConversation), c.start);
conversationsRouter.post("/upload", sendLimiter, chatMediaUpload.single("file"), c.uploadMedia);
conversationsRouter.get("/:id", validateRequest(v.idParam), c.conversation);
conversationsRouter.get("/:id/messages", validateRequest(v.idParam), c.messages);
conversationsRouter.post("/:id/messages", sendLimiter, validateRequest(v.sendMessage), c.send);
conversationsRouter.patch("/:id/read", validateRequest(v.idParam), c.markRead);

/** /admin/notifications — announcements need Settings → edit. */
export const adminNotificationsRouter = Router();
adminNotificationsRouter.use(authMiddleware);
adminNotificationsRouter.get("/broadcasts", requirePermission("Settings", "view"), c.broadcasts);
adminNotificationsRouter.post("/broadcast", requirePermission("Settings", "edit"), validateRequest(v.broadcast), c.broadcast);
