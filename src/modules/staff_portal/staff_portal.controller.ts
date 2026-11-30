import type { Request, Response } from "express";
import catchAsync from "../../utils/catchAsync.js";
import sendResponse from "../../utils/sendResponse.js";
import { parseQuery } from "../../utils/parseQuery.js";
import { providerOrderQuery } from "../orders/booking.validation.js";
import { staffPortalService as svc } from "./staff_portal.service.js";

const ok = (res: Response, message: string, data: unknown) =>
  sendResponse(res, { statusCode: 200, message, data });

const getMe = catchAsync(async (req: Request, res: Response) => ok(res, "Staff profile fetched", await svc.getMe(req.user.id)));

const listOrders = catchAsync(async (req: Request, res: Response) => {
  const { items, meta } = await svc.listMyOrders(req.user.id, parseQuery(providerOrderQuery, req.query));
  sendResponse(res, { statusCode: 200, message: "Assigned jobs fetched", data: items, meta });
});

const getOrder = catchAsync(async (req: Request, res: Response) => ok(res, "Job details fetched", await svc.getMyOrder(req.user.id, String(req.params.id))));

const startOrder = catchAsync(async (req: Request, res: Response) => ok(res, "Job started", await svc.actOnOrder(req.user.id, String(req.params.id), "start")));

const completeOrder = catchAsync(async (req: Request, res: Response) => {
  const code = typeof req.body?.code === "string" ? req.body.code : undefined;
  ok(res, "Job marked as completed", await svc.actOnOrder(req.user.id, String(req.params.id), "complete", code));
});

const getEarnings = catchAsync(async (req: Request, res: Response) => ok(res, "Earnings fetched", await svc.getEarnings(req.user.id)));

export const staffPortalController = { getMe, listOrders, getOrder, startOrder, completeOrder, getEarnings };
