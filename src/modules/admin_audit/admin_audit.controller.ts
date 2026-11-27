import type { Request, Response } from "express";
import catchAsync from "../../utils/catchAsync.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { adminAuditService } from "./admin_audit.service.js";
import { auditListQuery } from "./admin_audit.validation.js";

const list = catchAsync(async (req: Request, res: Response) => {
  const { items, meta } = await adminAuditService.list(parseQuery(auditListQuery, req.query));
  sendResponse(res, { statusCode: 200, message: "Audit logs fetched", data: items, meta });
});

const exportCsv = catchAsync(async (req: Request, res: Response) => {
  const csv = await adminAuditService.exportCsv(parseQuery(auditListQuery.partial(), req.query));
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="audit-logs.csv"');
  res.send(csv);
});

const getById = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Audit log fetched", data: await adminAuditService.getById(String(req.params.id)) });
});

export const adminAuditController = { list, exportCsv, getById };
