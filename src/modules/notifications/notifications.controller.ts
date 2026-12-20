import type { Request } from "express";
import AppError from "../../errors/AppError.js";
import { auditFromRequest } from "../../utils/audit.js";
import { assertUploadConfigured } from "../../utils/cloudinaryGuard.js";
import { uploadChatMedia } from "../../utils/documentUpload.js";
import catchAsync from "../../utils/catchAsync.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { broadcastService } from "./broadcast.service.js";
import { conversationService } from "./conversation.service.js";
import { notificationService } from "./notification.service.js";
import { messagesQuery, notificationQuery, pageQuery } from "./notifications.validation.js";
import { sseHub } from "./realtime.js";

const id = (req: Request) => String(req.params.id);
type Res = Parameters<typeof sendResponse>[0];
const ok = (res: Res, message: string, data?: unknown, statusCode = 200) => sendResponse(res, { statusCode, message, data: data as never });
const page = (res: Res, message: string, r: { items: unknown; meta: unknown }) => sendResponse(res, { statusCode: 200, message, data: r.items as never, meta: r.meta as never });
const me = (req: Request) => ({ id: req.user.id, role: req.user.role });

/* notifications */
const list = catchAsync(async (req, res) => page(res, "Notifications retrieved successfully", await notificationService.list(req.user.id, parseQuery(notificationQuery, req.query))));
const unread = catchAsync(async (req, res) => ok(res, "Unread counts retrieved successfully", await notificationService.unreadSummary(req.user.id)));
const readOne = catchAsync(async (req, res) => ok(res, "Notification marked as read", await notificationService.markRead(req.user.id, id(req))));
const readAll = catchAsync(async (req, res) => ok(res, "All notifications marked as read", await notificationService.markAllRead(req.user.id)));
const removeOne = catchAsync(async (req, res) => { await notificationService.remove(req.user.id, id(req)); ok(res, "Notification deleted"); });
/** GET /me/stream — Server-Sent Events: notification, message, read and unread events for the signed-in user. */
const stream = (req: Request, res: Parameters<typeof sseHub.attach>[1]) => sseHub.attach(req.user.id, res);

/* conversations */
const conversations = catchAsync(async (req, res) => page(res, "Conversations retrieved successfully", await conversationService.list(me(req), parseQuery(pageQuery, req.query))));
const conversation = catchAsync(async (req, res) => ok(res, "Conversation retrieved successfully", await conversationService.get(me(req), id(req))));
const start = catchAsync(async (req, res) => ok(res, "Conversation ready", await conversationService.start(me(req), req.body), 201));
const messages = catchAsync(async (req, res) => page(res, "Messages retrieved successfully", await conversationService.messages(me(req), id(req), parseQuery(messagesQuery, req.query))));
const send = catchAsync(async (req, res) => ok(res, "Message sent", await conversationService.send(me(req), id(req), req.body.body), 201));
const markRead = catchAsync(async (req, res) => ok(res, "Conversation marked as read", await conversationService.markRead(me(req), id(req))));
const uploadMedia = catchAsync(async (req, res) => {
  if (!req.file) throw new AppError("Select a file or voice note to upload", 400);
  assertUploadConfigured("Chat attachments");
  const uploaded = await uploadChatMedia(req.file);
  ok(res, "Attachment uploaded", {
    url: uploaded.url,
    name: uploaded.originalName,
    mimeType: req.file.mimetype.split(";")[0]!.trim().toLowerCase(),
    size: uploaded.bytes,
  }, 201);
});

/* admin */
const broadcast = catchAsync(async (req, res) => {
  const b = req.body as { title: string; body: string; href?: string; audience: "ALL" | "CUSTOMERS" | "PROVIDERS" | "ADMINS"; channels: ("in_app" | "email")[] };
  const result = await broadcastService.send(req.user.id, b);
  await auditFromRequest(req, { action: "notification.broadcast", category: "OTHER", entityType: "Broadcast", entityId: result.id, entityLabel: b.title, summary: `Sent the announcement "${b.title}" to ${b.audience.toLowerCase()}`, after: { audience: b.audience, channels: b.channels }, metadata: { recipients: result.recipients } });
  ok(res, `Announcement sent to ${result.recipients} account${result.recipients === 1 ? "" : "s"}`, result, 201);
});
const broadcasts = catchAsync(async (req, res) => page(res, "Announcements retrieved successfully", await broadcastService.history(parseQuery(pageQuery, req.query))));

export const notificationsController = { list, unread, readOne, readAll, removeOne, stream, conversations, conversation, start, messages, send, markRead, uploadMedia, broadcast, broadcasts };
