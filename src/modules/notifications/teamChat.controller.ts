import type { Request } from "express";
import AppError from "../../errors/AppError.js";
import catchAsync from "../../utils/catchAsync.js";
import { assertUploadConfigured } from "../../utils/cloudinaryGuard.js";
import { uploadChatMedia } from "../../utils/documentUpload.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { messagesQuery } from "./notifications.validation.js";
import { teamChatService } from "./teamChat.service.js";

type Res = Parameters<typeof sendResponse>[0];
const ok = (res: Res, message: string, data?: unknown, statusCode = 200) =>
  sendResponse(res, { statusCode, message, data: data as never });
const page = (res: Res, message: string, r: { items: unknown; meta: unknown }) =>
  sendResponse(res, { statusCode: 200, message, data: r.items as never, meta: r.meta as never });

const staffId = (req: Request) => String(req.params.staffId);

const providerList = catchAsync(async (req, res) =>
  page(res, "Team conversations retrieved successfully", await teamChatService.providerList(req.user.id)),
);
const providerMessages = catchAsync(async (req, res) =>
  page(
    res,
    "Team messages retrieved successfully",
    await teamChatService.providerMessages(req.user.id, staffId(req), parseQuery(messagesQuery, req.query)),
  ),
);
const providerSend = catchAsync(async (req, res) =>
  ok(res, "Message sent", await teamChatService.providerSend(req.user.id, staffId(req), req.body.body), 201),
);
const providerMarkRead = catchAsync(async (req, res) =>
  ok(res, "Team conversation marked as read", await teamChatService.providerMarkRead(req.user.id, staffId(req))),
);

const staffThread = catchAsync(async (req, res) =>
  ok(res, "Team conversation retrieved successfully", await teamChatService.staffGetThread(req.user.id)),
);
const staffMessages = catchAsync(async (req, res) =>
  page(
    res,
    "Team messages retrieved successfully",
    await teamChatService.staffMessages(req.user.id, parseQuery(messagesQuery, req.query)),
  ),
);
const staffSend = catchAsync(async (req, res) =>
  ok(res, "Message sent", await teamChatService.staffSend(req.user.id, req.body.body), 201),
);
const staffMarkRead = catchAsync(async (req, res) =>
  ok(res, "Team conversation marked as read", await teamChatService.staffMarkRead(req.user.id)),
);

const uploadMedia = catchAsync(async (req, res) => {
  if (!req.file) throw new AppError("Select a file or voice note to upload", 400);
  assertUploadConfigured("Team chat attachments");
  const uploaded = await uploadChatMedia(req.file);
  ok(
    res,
    "Attachment uploaded",
    {
      url: uploaded.url,
      name: uploaded.originalName,
      mimeType: req.file.mimetype.split(";")[0]!.trim().toLowerCase(),
      size: uploaded.bytes,
    },
    201,
  );
});

export const teamChatController = {
  providerList,
  providerMessages,
  providerSend,
  providerMarkRead,
  staffThread,
  staffMessages,
  staffSend,
  staffMarkRead,
  uploadMedia,
};
