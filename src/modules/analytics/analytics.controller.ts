import type { Request } from "express";
import { prisma } from "../../config/prisma.js";
import catchAsync from "../../utils/catchAsync.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { can, MODULES, SUPER_ADMIN_KEY } from "../admin_roles/permissions.js";
import { adminOverviewService } from "./admin.overview.service.js";
import { adminReportsService } from "./admin.reports.service.js";
import { crmService } from "./crm.service.js";
import { providerAnalyticsService } from "./provider.analytics.service.js";
import { customerQuery, followUpListQuery, rangeQuery, reportQuery } from "./analytics.validation.js";

const id = (req: Request) => String(req.params.id);
const customerId = (req: Request) => String(req.params.customerId);
type Res = Parameters<typeof sendResponse>[0];
const ok = (res: Res, message: string, data?: unknown, statusCode = 200) => sendResponse(res, { statusCode, message, data: data as never });
const page = (res: Res, message: string, r: { items: unknown; meta: unknown }) => sendResponse(res, { statusCode: 200, message, data: r.items as never, meta: r.meta as never });

/* provider */
const customers = catchAsync(async (req, res) => page(res, "Customers retrieved successfully", await crmService.list(req.user.id, parseQuery(customerQuery, req.query))));
const customer = catchAsync(async (req, res) => ok(res, "Customer retrieved successfully", await crmService.detail(req.user.id, customerId(req))));
const segments = catchAsync(async (req, res) => ok(res, "Segments retrieved successfully", await crmService.segments(req.user.id)));
const notes = catchAsync(async (req, res) => ok(res, "Notes retrieved successfully", await crmService.listNotes(req.user.id, customerId(req))));
const addNote = catchAsync(async (req, res) => ok(res, "Note saved", await crmService.addNote(req.user.id, customerId(req), req.body.text), 201));
const deleteNote = catchAsync(async (req, res) => { await crmService.deleteNote(req.user.id, id(req)); ok(res, "Note deleted"); });
const followUps = catchAsync(async (req, res) => ok(res, "Follow-ups retrieved successfully", await crmService.listFollowUps(req.user.id, customerId(req))));
const addFollowUp = catchAsync(async (req, res) => ok(res, "Follow-up scheduled", await crmService.addFollowUp(req.user.id, customerId(req), req.body), 201));
const updateFollowUp = catchAsync(async (req, res) => ok(res, "Follow-up updated", await crmService.updateFollowUp(req.user.id, id(req), req.body)));
const deleteFollowUp = catchAsync(async (req, res) => { await crmService.deleteFollowUp(req.user.id, id(req)); ok(res, "Follow-up deleted"); });
const dueFollowUps = catchAsync(async (req, res) => page(res, "Follow-ups retrieved successfully", await crmService.dueFollowUps(req.user.id, parseQuery(followUpListQuery, req.query))));
const setTags = catchAsync(async (req, res) => ok(res, "Tags saved", await crmService.setTags(req.user.id, customerId(req), req.body.tags)));
const analytics = catchAsync(async (req, res) => ok(res, "Analytics retrieved successfully", await providerAnalyticsService.get(req.user.id, parseQuery(rangeQuery, req.query).range)));

/* admin */
const overview = catchAsync(async (req, res) => {
  const a = await prisma.account.findUnique({ where: { id: req.user.id }, select: { adminRole: { select: { key: true, permissions: true } } } });
  const all = a?.adminRole?.key === SUPER_ADMIN_KEY;
  const modules = all ? "all" as const : MODULES.filter((m) => can(a?.adminRole?.permissions, m, "view"));
  const finance = all || (modules !== "all" && modules.includes("Payments"));
  ok(res, "Overview retrieved successfully", await adminOverviewService.get(parseQuery(rangeQuery, req.query).range, { finance, modules }));
});
const report = catchAsync(async (req, res) => {
  const q = parseQuery(reportQuery, req.query);
  const r = await adminReportsService.get(req.params.type as never, q.range);
  if (q.format === "csv") {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="report-${r.type}-${r.range}.csv"`);
    res.send(adminReportsService.toCsvText(r));
    return;
  }
  ok(res, "Report generated successfully", r);
});

export const analyticsController = { customers, customer, segments, notes, addNote, deleteNote, followUps, addFollowUp, updateFollowUp, deleteFollowUp, dueFollowUps, setTags, analytics, overview, report };
