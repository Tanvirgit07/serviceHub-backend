import type { Request, Response } from "express";
import AppError from "../../errors/AppError.js";
import catchAsync from "../../utils/catchAsync.js";
import { auditFromRequest } from "../../utils/audit.js";
import sendResponse from "../../utils/sendResponse.js";
import { assertGroup, getPublicPlatform, platformService } from "./platform.service.js";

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

export const settingsController = { getAll, update, publicPlatform };
