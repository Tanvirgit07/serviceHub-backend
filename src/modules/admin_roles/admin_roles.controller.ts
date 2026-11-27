import type { Request, Response } from "express";
import catchAsync from "../../utils/catchAsync.js";
import { auditFromRequest } from "../../utils/audit.js";
import sendResponse from "../../utils/sendResponse.js";
import { adminRolesService } from "./admin_roles.service.js";
import type { CreateRoleDto, UpdateRoleDto } from "./admin_roles.validation.js";

const list = catchAsync(async (_req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Roles fetched", data: await adminRolesService.list() });
});
const getById = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Role fetched", data: await adminRolesService.getById(String(req.params.id)) });
});
const create = catchAsync(async (req: Request, res: Response) => {
  const role = await adminRolesService.create(req.body as CreateRoleDto, req.user.id);
  await auditFromRequest(req, { action: "role.create", entityType: "Role", entityId: role.id, entityLabel: role.name });
  sendResponse(res, { statusCode: 201, message: "Role created", data: role });
});
const update = catchAsync(async (req: Request, res: Response) => {
  const role = await adminRolesService.update(String(req.params.id), req.body as UpdateRoleDto, req.user.id);
  await auditFromRequest(req, { action: "role.update", entityType: "Role", entityId: role.id, entityLabel: role.name, metadata: { fields: Object.keys(req.body as object) } });
  sendResponse(res, { statusCode: 200, message: "Role updated", data: role });
});
const remove = catchAsync(async (req: Request, res: Response) => {
  const r = await adminRolesService.remove(String(req.params.id));
  await auditFromRequest(req, { action: "role.delete", entityType: "Role", entityId: r.id, entityLabel: r.name });
  sendResponse(res, { statusCode: 200, message: "Role deleted" });
});

export const adminRolesController = { list, getById, create, update, remove };
