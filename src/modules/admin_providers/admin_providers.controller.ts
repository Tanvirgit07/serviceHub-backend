import type { Request, Response } from "express";
import catchAsync from "../../utils/catchAsync.js";
import { auditFromRequest } from "../../utils/audit.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { adminProvidersService } from "./admin_providers.service.js";
import { providerListQuery } from "./admin_providers.validation.js";

const list = catchAsync(async (req: Request, res: Response) => {
  const { items, meta } = await adminProvidersService.list(parseQuery(providerListQuery, req.query));
  sendResponse(res, { statusCode: 200, message: "Providers fetched", data: items, meta });
});

const getById = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Provider fetched", data: await adminProvidersService.getById(String(req.params.id)) });
});

const setStatus = catchAsync(async (req: Request, res: Response) => {
  const { status, reason } = req.body as { status: "ACTIVE" | "INACTIVE" | "SUSPENDED"; reason?: string };
  const result = await adminProvidersService.setStatus(String(req.params.id), status);
  await auditFromRequest(req, { action: `provider.${status.toLowerCase()}`, entityType: "Provider", entityId: result.id, entityLabel: result.name, before: { status: result.previousStatus }, after: { status }, metadata: reason ? { reason } : undefined });
  sendResponse(res, { statusCode: 200, message: `Provider ${status === "ACTIVE" ? "activated" : status === "SUSPENDED" ? "suspended" : "deactivated"}`, data: result });
});

export const adminProvidersController = { list, getById, setStatus };
