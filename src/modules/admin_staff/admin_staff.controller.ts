import type { Request, Response } from "express";
import catchAsync from "../../utils/catchAsync.js";
import { auditFromRequest } from "../../utils/audit.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { adminStaffService } from "./admin_staff.service.js";
import { staffListQuery, type CreateStaffDto, type UpdateStaffDto } from "./admin_staff.validation.js";

const list = catchAsync(async (req: Request, res: Response) => {
  const { items, meta } = await adminStaffService.list(parseQuery(staffListQuery, req.query));
  sendResponse(res, { statusCode: 200, message: "Staff fetched", data: items, meta });
});
const getById = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Staff member fetched", data: await adminStaffService.getById(String(req.params.id)) });
});
const create = catchAsync(async (req: Request, res: Response) => {
  const result = await adminStaffService.create(req.body as CreateStaffDto, req.user.id);
  await auditFromRequest(req, { action: "staff.invite", entityType: "Staff", entityId: result.staff.id, entityLabel: result.staff.email, metadata: { role: result.staff.roleName } });
  sendResponse(res, { statusCode: 201, message: "Invitation created", data: result });
});
const update = catchAsync(async (req: Request, res: Response) => {
  const { before, after } = await adminStaffService.update(String(req.params.id), req.body as UpdateStaffDto, req.user.id);
  await auditFromRequest(req, { action: "staff.update", entityType: "Staff", entityId: after.id, entityLabel: after.email, metadata: { before: { role: before.roleName, status: before.status, name: before.name }, after: { role: after.roleName, status: after.status, name: after.name } } });
  sendResponse(res, { statusCode: 200, message: "Staff member updated", data: after });
});
const remove = catchAsync(async (req: Request, res: Response) => {
  const r = await adminStaffService.remove(String(req.params.id), req.user.id);
  await auditFromRequest(req, { action: "staff.delete", entityType: "Staff", entityId: r.id, entityLabel: r.name });
  sendResponse(res, { statusCode: 200, message: "Staff member removed" });
});
const resendInvite = catchAsync(async (req: Request, res: Response) => {
  const result = await adminStaffService.resendInvite(String(req.params.id), req.user.id);
  await auditFromRequest(req, { action: "staff.reinvite", entityType: "Staff", entityId: result.staff.id, entityLabel: result.staff.email });
  sendResponse(res, { statusCode: 200, message: "Invitation re-sent", data: result });
});

export const adminStaffController = { list, getById, create, update, remove, resendInvite };
