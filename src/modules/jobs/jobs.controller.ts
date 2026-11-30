import type { Request, Response } from "express";
import catchAsync from "../../utils/catchAsync.js";
import sendResponse from "../../utils/sendResponse.js";
import { jobsService as svc } from "./jobs.service.js";

const ok = (res: Response, message: string, data: unknown, statusCode = 200) =>
  sendResponse(res, { statusCode, message, data });

const listPublic = catchAsync(async (req: Request, res: Response) => {
  const { items, meta } = await svc.listPublicJobs(req.query as Record<string, string>);
  sendResponse(res, { statusCode: 200, message: "Open jobs fetched", data: items, meta });
});

const getPublic = catchAsync(async (req: Request, res: Response) => ok(res, "Job fetched", await svc.getPublicJob(String(req.params.id))));
const apply = catchAsync(async (req: Request, res: Response) => ok(res, "Application submitted successfully", await svc.applyToJob(String(req.params.id), req.body), 201));

const listProvider = catchAsync(async (req: Request, res: Response) => ok(res, "Job circulars fetched", await svc.listProviderJobs(req.user.id)));
const createProvider = catchAsync(async (req: Request, res: Response) => ok(res, "Job circular published", await svc.createProviderJob(req.user.id, req.body), 201));
const updateProvider = catchAsync(async (req: Request, res: Response) => ok(res, "Job circular updated", await svc.updateProviderJob(req.user.id, String(req.params.id), req.body)));
const deleteProvider = catchAsync(async (req: Request, res: Response) => { await svc.deleteProviderJob(req.user.id, String(req.params.id)); ok(res, "Job circular deleted", null); });
const listApplications = catchAsync(async (req: Request, res: Response) => ok(res, "Applications fetched", await svc.listJobApplications(req.user.id, String(req.params.id))));
const decideApplication = catchAsync(async (req: Request, res: Response) => ok(res, "Application updated", await svc.decideApplication(req.user.id, String(req.params.appId), req.body)));

const listAdmin = catchAsync(async (req: Request, res: Response) => {
  const { items, meta } = await svc.listAdminJobs(req.query as Record<string, string>);
  sendResponse(res, { statusCode: 200, message: "Jobs fetched", data: items, meta });
});
const moderateAdmin = catchAsync(async (req: Request, res: Response) => ok(res, "Job moderation updated", await svc.moderateJob(String(req.params.id), req.body)));

export const jobsController = {
  listPublic,
  getPublic,
  apply,
  listProvider,
  createProvider,
  updateProvider,
  deleteProvider,
  listApplications,
  decideApplication,
  listAdmin,
  moderateAdmin,
};
