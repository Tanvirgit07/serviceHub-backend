import type { Request, Response } from "express";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import catchAsync from "../../utils/catchAsync.js";
import { auditFromRequest } from "../../utils/audit.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { adminBusinessesService as admin, type Decision } from "./admin_businesses.service.js";
import { businessService as svc } from "./business.service.js";
import { adminBusinessQuery, verificationQuery } from "./business.validation.js";

const id = (req: Request) => String(req.params.id);
const body = <T>(req: Request) => req.body as T;
const nameOf = async (accountId: string) => (await prisma.account.findUnique({ where: { id: accountId }, select: { name: true } }))?.name ?? "Provider";
const ok = (res: Response, message: string, data?: unknown, statusCode = 200) => sendResponse(res, { statusCode, message, data: data as never });

/* --------------------------------- provider --------------------------------- */
const getProfile = catchAsync(async (req, res) => ok(res, "Business profile fetched", await svc.getProfile(req.user.id)));
const saveProfile = catchAsync(async (req, res) => ok(res, "Business profile saved", await svc.saveProfile(req.user.id, await nameOf(req.user.id), body(req))));

const imageUpload = (field: "logoUrl" | "coverUrl", message: string) => catchAsync(async (req, res) => {
  if (!req.file) throw new AppError("Please choose an image", 400);
  ok(res, message, await svc.uploadBusinessImage(req.user.id, req.file, field));
});
const uploadLogo = imageUpload("logoUrl", "Logo updated");
const uploadCover = imageUpload("coverUrl", "Cover photo updated");

const addDocument = catchAsync(async (req, res) => {
  if (!req.file) throw new AppError("Please choose a PDF or image file", 400);
  const r = await svc.addDocument(req.user.id, await nameOf(req.user.id), body<{ type: "TRADE_LICENSE" | "NID" | "TIN" | "OTHER" }>(req).type, req.file);
  ok(res, r.status === "PENDING" ? "Document uploaded — your business is back in the review queue" : "Document uploaded", r, 201);
});
const removeDocument = catchAsync(async (req, res) => { await svc.removeDocument(req.user.id, id(req)); ok(res, "Document removed"); });

const getSettings = catchAsync(async (req, res) => ok(res, "Settings fetched", await svc.getSettings(req.user.id)));
const saveSettings = catchAsync(async (req, res) => ok(res, "Settings saved", await svc.saveSettings(req.user.id, body(req))));

const listStaff = catchAsync(async (req, res) => ok(res, "Staff fetched", await svc.listStaff(req.user.id)));
const createStaff = catchAsync(async (req, res) => ok(res, "Staff member added", await svc.createStaff(req.user.id, body(req)), 201));
const updateStaff = catchAsync(async (req, res) => ok(res, "Staff member updated", await svc.updateStaff(req.user.id, id(req), body(req))));
const deleteStaff = catchAsync(async (req, res) => { await svc.deleteStaff(req.user.id, id(req)); ok(res, "Staff member removed"); });
const sendStaffInvite = catchAsync(async (req, res) => ok(res, "Invitation link generated", await svc.sendStaffInvite(req.user.id, id(req))));
const getPayrollSummary = catchAsync(async (req, res) => ok(res, "Payroll summary fetched", await svc.getPayrollSummary(req.user.id)));
const getStaffLedger = catchAsync(async (req, res) => ok(res, "Staff ledger fetched", await svc.getStaffLedger(req.user.id, id(req))));
const recordStaffPayout = catchAsync(async (req, res) => ok(res, "Payout recorded", await svc.recordStaffPayout(req.user.id, id(req), body(req))));

/* ----------------------------------- public ---------------------------------- */
const publicProfile = catchAsync(async (req, res) => ok(res, "Provider fetched", await svc.getPublicProfile(id(req))));

/* ------------------------------------ admin ----------------------------------- */
const list = catchAsync(async (req, res) => {
  const { items, meta } = await admin.list(parseQuery(adminBusinessQuery, req.query));
  sendResponse(res, { statusCode: 200, message: "Businesses fetched", data: items, meta });
});
const get = catchAsync(async (req, res) => ok(res, "Business fetched", await admin.getById(id(req))));
const verifications = catchAsync(async (req, res) => {
  const { items, meta } = await admin.verifications(parseQuery(verificationQuery, req.query));
  sendResponse(res, { statusCode: 200, message: "Verification queue fetched", data: items, meta });
});

const DONE: Record<Decision, { action: string; summary: string; message: string }> = {
  verify: { action: "business.verified", summary: "Verified business", message: "Business verified" },
  reject: { action: "business.rejected", summary: "Rejected business", message: "Business rejected" },
  suspend: { action: "business.suspended", summary: "Suspended business", message: "Business suspended" },
  reactivate: { action: "business.reactivated", summary: "Reactivated business", message: "Business reactivated" },
};
const decision = (d: Decision) => catchAsync(async (req, res) => {
  const note = body<{ note?: string }>(req).note ?? "";
  const r = await admin.decide(id(req), d, { id: req.user.id, name: await nameOf(req.user.id) }, note);
  await auditFromRequest(req, { action: DONE[d].action, summary: DONE[d].summary, entityType: "Business", entityId: r.id, entityLabel: r.name, before: { status: r.before }, after: { status: r.after }, metadata: note ? { note } : undefined });
  ok(res, DONE[d].message, r);
});

const getNote = catchAsync(async (req, res) => ok(res, "Note fetched", await admin.getNote(id(req))));
const saveNote = catchAsync(async (req, res) => {
  const r = await admin.saveNote(id(req), body<{ note: string }>(req).note);
  await auditFromRequest(req, { action: "business.note", summary: "Updated business note", category: "BUSINESS", entityType: "Business", entityId: id(req), entityLabel: r.name });
  ok(res, "Note saved", { note: r.note });
});

export const businessController = {
  getProfile, saveProfile, uploadLogo, uploadCover, addDocument, removeDocument, getSettings, saveSettings,
  listStaff, createStaff, updateStaff, deleteStaff, sendStaffInvite, getPayrollSummary, getStaffLedger, recordStaffPayout, publicProfile,
  list, get, verifications, verify: decision("verify"), reject: decision("reject"), suspend: decision("suspend"), reactivate: decision("reactivate"), getNote, saveNote,
};
