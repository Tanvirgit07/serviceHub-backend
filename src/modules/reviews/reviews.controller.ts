import type { Request } from "express";
import { auditFromRequest } from "../../utils/audit.js";
import catchAsync from "../../utils/catchAsync.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { reviewAdminService } from "./review.admin.service.js";
import { reviewCustomerService } from "./review.customer.service.js";
import { reviewProviderService } from "./review.provider.service.js";
import { reviewPublicService } from "./review.public.service.js";
import { adminReviewQuery, myReviewQuery, providerReviewQuery, publicReviewQuery } from "./reviews.validation.js";

const id = (req: Request) => String(req.params.id);
const body = <T>(req: Request) => req.body as T;
type Res = Parameters<typeof sendResponse>[0];
const ok = (res: Res, message: string, data?: unknown, statusCode = 200) => sendResponse(res, { statusCode, message, data: data as never });
const page = (res: Res, message: string, r: { items: unknown; meta: unknown }) => sendResponse(res, { statusCode: 200, message, data: r.items as never, meta: r.meta as never });

/* ------------------------------------------------- public ------------------------------------------------- */
const serviceReviews = catchAsync(async (req, res) => page(res, "Reviews retrieved successfully", await reviewPublicService.forService(id(req), parseQuery(publicReviewQuery, req.query))));
const providerReviews = catchAsync(async (req, res) => page(res, "Reviews retrieved successfully", await reviewPublicService.forProvider(id(req), parseQuery(publicReviewQuery, req.query))));

/* ------------------------------------------------ customer ------------------------------------------------ */
const create = catchAsync(async (req, res) => ok(res, "Thank you — your review has been posted", await reviewCustomerService.create(req.user.id, id(req), body(req)), 201));
const update = catchAsync(async (req, res) => ok(res, "Review updated", await reviewCustomerService.update(req.user.id, id(req), body(req))));
const remove = catchAsync(async (req, res) => { await reviewCustomerService.remove(req.user.id, id(req)); ok(res, "Review deleted"); });
const listMine = catchAsync(async (req, res) => page(res, "Your reviews retrieved successfully", await reviewCustomerService.listMine(req.user.id, parseQuery(myReviewQuery, req.query))));
const listPending = catchAsync(async (req, res) => page(res, "Orders waiting for a review retrieved successfully", await reviewCustomerService.listPending(req.user.id, parseQuery(myReviewQuery, req.query))));

/* ------------------------------------------------ provider ------------------------------------------------ */
const providerList = catchAsync(async (req, res) => page(res, "Reviews retrieved successfully", await reviewProviderService.list(req.user.id, parseQuery(providerReviewQuery, req.query))));
const saveReply = catchAsync(async (req, res) => ok(res, "Reply published", await reviewProviderService.saveReply(req.user.id, id(req), body<{ text: string }>(req).text)));
const removeReply = catchAsync(async (req, res) => { await reviewProviderService.removeReply(req.user.id, id(req)); ok(res, "Reply removed"); });
const report = catchAsync(async (req, res) => ok(res, "Review reported to ServiceHub for moderation", await reviewProviderService.report(req.user.id, id(req), body<{ reason: string }>(req).reason), 201));

/* ------------------------------------------------- admin -------------------------------------------------- */
const adminList = catchAsync(async (req, res) => page(res, "Reviews retrieved successfully", await reviewAdminService.list(parseQuery(adminReviewQuery, req.query))));
const adminGet = catchAsync(async (req, res) => ok(res, "Review retrieved successfully", await reviewAdminService.get(id(req))));

const hide = catchAsync(async (req, res) => {
  const reason = body<{ reason: string }>(req).reason;
  const r = await reviewAdminService.hide(id(req), req.user.id, reason);
  await auditFromRequest(req, { action: "review.hide", summary: "Hid a review", entityType: "Review", entityId: id(req), entityLabel: `Review of ${r.review.service.title}`, before: r.before, after: r.after, metadata: { reason } });
  ok(res, "Review hidden", r.review);
});
const show = catchAsync(async (req, res) => {
  const r = await reviewAdminService.show(id(req), req.user.id);
  await auditFromRequest(req, { action: "review.show", summary: "Published a review", entityType: "Review", entityId: id(req), entityLabel: `Review of ${r.review.service.title}`, before: r.before, after: r.after });
  ok(res, "Review is visible again", r.review);
});
const dismissReports = catchAsync(async (req, res) => {
  const note = body<{ note: string }>(req).note;
  const r = await reviewAdminService.dismissReports(id(req), req.user.id, note);
  await auditFromRequest(req, { action: "review.dismiss_report", summary: "Dismissed the reports on a review", entityType: "Review", entityId: id(req), entityLabel: `Review of ${r.review.service.title}`, before: r.before, after: r.after, metadata: { note } });
  ok(res, "Reports dismissed", r.review);
});

export const reviewsController = { serviceReviews, providerReviews, create, update, remove, listMine, listPending, providerList, saveReply, removeReply, report, adminList, adminGet, hide, show, dismissReports };
