import type { Request, Response } from "express";
import catchAsync from "../../utils/catchAsync.js";
import { auditFromRequest } from "../../utils/audit.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { adminCustomersService } from "./admin_customers.service.js";
import { customerListQuery } from "./admin_customers.validation.js";

const list = catchAsync(async (req: Request, res: Response) => {
  const { items, meta } = await adminCustomersService.list(parseQuery(customerListQuery, req.query));
  sendResponse(res, { statusCode: 200, message: "Customers fetched", data: items, meta });
});

const exportCsv = catchAsync(async (req: Request, res: Response) => {
  const csv = await adminCustomersService.exportCsv(parseQuery(customerListQuery.partial(), req.query));
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="customers.csv"');
  res.send(csv);
});

const getById = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: 200, message: "Customer fetched", data: await adminCustomersService.getById(String(req.params.id)) });
});

const setStatus = catchAsync(async (req: Request, res: Response) => {
  const { status, reason } = req.body as { status: "ACTIVE" | "INACTIVE" | "SUSPENDED"; reason?: string };
  const result = await adminCustomersService.setStatus(String(req.params.id), status);
  await auditFromRequest(req, { action: `customer.${status.toLowerCase()}`, entityType: "Customer", entityId: result.id, entityLabel: result.name, before: { status: result.previousStatus }, after: { status }, metadata: reason ? { reason } : undefined });
  sendResponse(res, { statusCode: 200, message: `Customer ${status === "ACTIVE" ? "activated" : status === "SUSPENDED" ? "suspended" : "deactivated"}`, data: result });
});

const bulkSetStatus = catchAsync(async (req: Request, res: Response) => {
  const { ids, status, reason } = req.body as { ids: string[]; status: "ACTIVE" | "INACTIVE" | "SUSPENDED"; reason?: string };
  const result = await adminCustomersService.bulkSetStatus(ids, status);
  await auditFromRequest(req, { action: `customer.bulk_${status.toLowerCase()}`, entityType: "Customer", metadata: { count: result.updated, reason } });
  sendResponse(res, { statusCode: 200, message: `${result.updated} customer(s) updated`, data: result });
});

const remove = catchAsync(async (req: Request, res: Response) => {
  const result = await adminCustomersService.remove(String(req.params.id));
  await auditFromRequest(req, { action: "customer.delete", entityType: "Customer", entityId: result.id, entityLabel: result.name, metadata: { reason: (req.body as { reason?: string } | undefined)?.reason } });
  sendResponse(res, { statusCode: 200, message: "Customer deleted" });
});

export const adminCustomersController = { list, exportCsv, getById, setStatus, bulkSetStatus, remove };
