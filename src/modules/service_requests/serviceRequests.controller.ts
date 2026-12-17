import type { Request, Response } from "express";
import catchAsync from "../../utils/catchAsync.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { serviceRequestsService } from "./serviceRequests.service.js";
import { listServiceRequestsQuery } from "./serviceRequests.validation.js";

const id = (req: Request) => String(req.params.id);
const ok = (res: Response, message: string, data?: unknown, statusCode = 200) => sendResponse(res, { statusCode, message, data: data as never });
const page = (res: Response, message: string, r: { items: unknown; meta: unknown }) =>
  sendResponse(res, { statusCode: 200, message, data: r.items as never, meta: r.meta as never });

const create = catchAsync(async (req, res) => ok(res, "Service request posted", await serviceRequestsService.create(req.user.id, req.body), 201));
const listMine = catchAsync(async (req, res) => page(res, "Your service requests retrieved", await serviceRequestsService.listMine(req.user.id, parseQuery(listServiceRequestsQuery, req.query))));
const cancelMine = catchAsync(async (req, res) => ok(res, "Service request cancelled", await serviceRequestsService.cancelMine(req.user.id, id(req))));
const acceptOffer = catchAsync(async (req, res) => ok(res, "Offer accepted and booking created", await serviceRequestsService.acceptOffer(req.user.id, id(req), req.body), 201));

const listForProvider = catchAsync(async (req, res) => page(res, "Service requests retrieved", await serviceRequestsService.listForProvider(req.user.id, parseQuery(listServiceRequestsQuery, req.query))));
const sendOffer = catchAsync(async (req, res) => ok(res, "Offer sent to customer", await serviceRequestsService.sendOffer(req.user.id, id(req), req.body), 201));

const listForAdmin = catchAsync(async (req, res) => page(res, "Service requests retrieved", await serviceRequestsService.listForAdmin(parseQuery(listServiceRequestsQuery, req.query))));
const removeByAdmin = catchAsync(async (req, res) => { await serviceRequestsService.removeByAdmin(id(req)); ok(res, "Service request deleted"); });

export const serviceRequestsController = { create, listMine, cancelMine, acceptOffer, listForProvider, sendOffer, listForAdmin, removeByAdmin };
