import { z } from "zod";
import type { Request, Response } from "express";
import AppError from "../../errors/AppError.js";
import catchAsync from "../../utils/catchAsync.js";
import { auditFromRequest } from "../../utils/audit.js";
import { assertUploadConfigured } from "../../utils/cloudinaryGuard.js";
import { uploadImage } from "../../utils/imageUpload.js";
import sendResponse from "../../utils/sendResponse.js";
import { assertGroup, getPublicPlatform, platformService, submitContactMessage } from "./platform.service.js";

const getAll = catchAsync(async (_req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Settings fetched", data: await platformService.getAll() });
});

const update = catchAsync(async (req: Request, res: Response) => {
  const group = assertGroup(String(req.params.group));
  const patch = req.body as Record<string, unknown>;
  if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.keys(patch).length === 0) throw new AppError("Send at least one setting to update", 400);

  const result = await platformService.update(group, patch, req.user.id);
  if (result.changed.length > 0) {
    await auditFromRequest(req, {
      action: "settings.update",
      summary: `Updated ${group} settings`,
      category: "SETTINGS",
      entityType: "Settings",
      entityId: group,
      entityLabel: `${group[0]!.toUpperCase()}${group.slice(1)} settings`,
      before: result.before,
      after: result.after,
    });
  }
  sendResponse(res, { statusCode: 200, message: result.changed.length ? "Settings saved" : "No changes", data: result.settings });
});

const publicPlatform = catchAsync(async (_req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Platform info fetched", data: await getPublicPlatform() });
});

const contactSchema = z.object({
  name: z.string().trim().min(2, "Please enter your name").max(80),
  email: z.string().trim().email("Enter a valid email address").max(120),
  subject: z.string().trim().min(3, "Please add a subject").max(140),
  message: z.string().trim().min(10, "Message should be at least 10 characters").max(2000),
});

const submitContact = catchAsync(async (req: Request, res: Response) => {
  const parsed = contactSchema.safeParse(req.body);
  if (!parsed.success) throw parsed.error;
  const data = await submitContactMessage(parsed.data);
  sendResponse(res, { statusCode: 201, message: "Message sent! We will get back to you shortly.", data });
});

const uploadLogo = catchAsync(async (req: Request, res: Response) => {
  if (!req.file) throw new AppError("Select a logo image to upload", 400);
  assertUploadConfigured("Platform logo upload");
  const uploaded = await uploadImage(req.file, "servicehub/platform");
  const result = await platformService.update("general", { logoUrl: uploaded.url }, req.user.id);
  if (result.changed.length > 0) {
    await auditFromRequest(req, {
      action: "settings.update",
      summary: "Updated platform logo",
      category: "SETTINGS",
      entityType: "Settings",
      entityId: "general",
      entityLabel: "General settings",
      before: result.before,
      after: result.after,
    });
  }
  sendResponse(res, { statusCode: 200, message: "Platform logo updated", data: { logoUrl: uploaded.url } });
});

export const settingsController = { getAll, update, publicPlatform, submitContact, uploadLogo };
