import type { Request, Response } from "express";
import AppError from "../../errors/AppError.js";
import catchAsync from "../../utils/catchAsync.js";
import { auditFromRequest } from "../../utils/audit.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { categoriesService as svc } from "./categories.service.js";
import { categoryListQuery, requestListQuery } from "./categories.validation.js";

const id = (req: Request) => String(req.params.id);
const body = <T>(req: Request) => req.body as T;

/* ---------------------------------- public --------------------------------- */
const listPublic = catchAsync(async (_req, res: Response) => sendResponse(res, { statusCode: 200, message: "Categories fetched", data: await svc.listPublic() }));
const getPublic = catchAsync(async (req: Request, res: Response) => sendResponse(res, { statusCode: 200, message: "Category fetched", data: await svc.getPublic(String(req.params.slug)) }));

/* ---------------------------------- admin ---------------------------------- */
const list = catchAsync(async (req: Request, res: Response) => {
  const { items, meta } = await svc.list(parseQuery(categoryListQuery, req.query));
  sendResponse(res, { statusCode: 200, message: "Categories fetched", data: items, meta });
});
const get = catchAsync(async (req: Request, res: Response) => sendResponse(res, { statusCode: 200, message: "Category fetched", data: await svc.get(id(req)) }));

const create = catchAsync(async (req: Request, res: Response) => {
  const r = await svc.create(body(req));
  await auditFromRequest(req, { action: "category.create", entityType: "Category", entityId: r.category.id, entityLabel: r.category.name, after: r.after });
  sendResponse(res, { statusCode: 201, message: "Category created", data: r.category });
});

const update = catchAsync(async (req: Request, res: Response) => {
  const r = await svc.update(id(req), body(req));
  if (Object.keys(r.after).length) await auditFromRequest(req, { action: "category.update", entityType: "Category", entityId: r.category.id, entityLabel: r.category.name, before: r.before, after: r.after });
  sendResponse(res, { statusCode: 200, message: "Category updated", data: r.category });
});

const setStatus = catchAsync(async (req: Request, res: Response) => {
  const { status, force } = body<{ status: "ACTIVE" | "INACTIVE"; force?: boolean }>(req);
  const r = await svc.setStatus(id(req), status, force);
  await auditFromRequest(req, {
    action: status === "ACTIVE" ? "category.active" : "category.inactive", entityType: "Category", entityId: r.category.id, entityLabel: r.category.name,
    before: r.before, after: r.after, metadata: r.affectedServices && status === "INACTIVE" ? { forced: !!force, affectedServices: r.affectedServices } : undefined,
  });
  sendResponse(res, { statusCode: 200, message: status === "ACTIVE" ? "Category enabled" : "Category disabled", data: r.category });
});

const remove = catchAsync(async (req: Request, res: Response) => {
  const r = await svc.remove(id(req));
  await auditFromRequest(req, { action: "category.delete", entityType: "Category", entityId: r.id, entityLabel: r.name, before: r.before });
  sendResponse(res, { statusCode: 200, message: "Category deleted" });
});

const reorder = catchAsync(async (req: Request, res: Response) => {
  const r = await svc.reorder(body<{ ids: string[] }>(req).ids);
  await auditFromRequest(req, { action: "category.reorder", summary: "Reordered categories", entityType: "Category", entityLabel: "Category order", metadata: { count: r.count } });
  sendResponse(res, { statusCode: 200, message: "Order saved", data: r });
});

const uploadImage = catchAsync(async (req: Request, res: Response) => {
  if (!req.file) throw new AppError("Please choose an image", 400);
  const { url } = await svc.uploadImage(req.file);
  sendResponse(res, { statusCode: 201, message: "Image uploaded", data: { url } });
});

const addSub = catchAsync(async (req: Request, res: Response) => {
  const r = await svc.addSub(id(req), body<{ name: string }>(req).name);
  await auditFromRequest(req, { action: "category.subcategory_add", summary: "Added sub-category", entityType: "Category", entityId: r.category.id, entityLabel: r.category.name, after: { subCategory: r.sub.name } });
  sendResponse(res, { statusCode: 201, message: "Sub-category added", data: { id: r.sub.id, name: r.sub.name } });
});
const renameSub = catchAsync(async (req: Request, res: Response) => {
  const r = await svc.renameSub(id(req), String(req.params.subId), body<{ name: string }>(req).name);
  await auditFromRequest(req, { action: "category.subcategory_rename", summary: "Renamed sub-category", entityType: "Category", entityId: id(req), entityLabel: r.categoryName, before: { subCategory: r.before }, after: { subCategory: r.sub.name } });
  sendResponse(res, { statusCode: 200, message: "Sub-category updated", data: { id: r.sub.id, name: r.sub.name } });
});
const removeSub = catchAsync(async (req: Request, res: Response) => {
  const r = await svc.removeSub(id(req), String(req.params.subId));
  await auditFromRequest(req, { action: "category.subcategory_delete", summary: "Removed sub-category", entityType: "Category", entityId: id(req), entityLabel: r.categoryName, before: { subCategory: r.sub.name } });
  sendResponse(res, { statusCode: 200, message: "Sub-category removed" });
});

/* ------------------------------ category requests ------------------------------ */
const listRequests = catchAsync(async (req: Request, res: Response) => {
  const { items, meta } = await svc.listRequests(parseQuery(requestListQuery, req.query));
  sendResponse(res, { statusCode: 200, message: "Requests fetched", data: items, meta });
});
const reviewRequest = catchAsync(async (req: Request, res: Response) => {
  const input = body<{ decision: "approve" | "reject"; note?: string; name?: string }>(req);
  const r = await svc.reviewRequest(id(req), req.user.id, input);
  await auditFromRequest(req, {
    action: input.decision === "approve" ? "category_request.approved" : "category_request.rejected",
    summary: input.decision === "approve" ? "Approved category request" : "Rejected category request",
    category: "SERVICE", entityType: "Category request", entityId: r.request.id, entityLabel: r.request.name,
    after: { status: r.request.status, ...(r.category ? { category: r.category.name } : {}) }, metadata: input.note ? { note: input.note } : undefined,
  });
  sendResponse(res, { statusCode: 200, message: input.decision === "approve" ? "Request approved — category is live" : "Request rejected", data: r });
});

/* ---------------------------------- provider ---------------------------------- */
const providerList = catchAsync(async (req: Request, res: Response) => sendResponse(res, { statusCode: 200, message: "Categories fetched", data: await svc.listForProvider(req.user.id) }));
const providerToggle = catchAsync(async (req: Request, res: Response) => {
  const r = await svc.toggleForProvider(req.user.id, id(req), body<{ enabled?: boolean }>(req).enabled);
  sendResponse(res, { statusCode: 200, message: r.enabled ? `${r.name} turned on` : `${r.name} turned off`, data: r });
});
const providerCreateRequest = catchAsync(async (req: Request, res: Response) =>
  sendResponse(res, { statusCode: 201, message: "Request sent. We will review it soon.", data: await svc.createRequest(req.user.id, body(req)) }));
const providerListRequests = catchAsync(async (req: Request, res: Response) => sendResponse(res, { statusCode: 200, message: "Requests fetched", data: await svc.listMyRequests(req.user.id) }));

export const categoriesController = {
  listPublic, getPublic, list, get, create, update, setStatus, remove, reorder, uploadImage, addSub, renameSub, removeSub,
  listRequests, reviewRequest, providerList, providerToggle, providerCreateRequest, providerListRequests,
};
