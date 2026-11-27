import type { Request, Response } from "express";
import { trackServiceView } from "../analytics/views.service.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import catchAsync from "../../utils/catchAsync.js";
import { auditFromRequest } from "../../utils/audit.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { adminServiceService as admin, type Decision } from "./service.admin.service.js";
import { servicePublicService as pub } from "./service.public.service.js";
import { serviceService as svc } from "./service.service.js";
import {
  adminServiceQuery, favoritesQuery, moderationQueueQuery, providerServiceQuery, publicServiceQuery,
  legacyServiceQuery, type CreateServiceDto, type UpdateServiceDto,
} from "./service.validation.js";

const id = (req: Request) => String(req.params.id);
const body = <T>(req: Request) => req.body as T;
const ok = (res: Response, message: string, data?: unknown, statusCode = 200) => sendResponse(res, { statusCode, message, data: data as never });
const page = (res: Response, message: string, r: { items: unknown; meta: unknown }) => sendResponse(res, { statusCode: 200, message, data: r.items as never, meta: r.meta as never });
const nameOf = async (accountId: string) => (await prisma.account.findUnique({ where: { id: accountId }, select: { name: true } }))?.name ?? "Admin";

/* ------------------------------ provider (+ legacy routes) ------------------------------ */
const createService = catchAsync(async (req, res) => {
  const r = await svc.createService(req.user.id, body<CreateServiceDto>(req));
  ok(res, r.status === "PENDING_APPROVAL" ? "Service submitted for review" : r.verified ? "Service saved as a draft" : "Service saved as a draft. Verify your business to publish it.", r.service, 201);
});
const updateService = catchAsync(async (req, res) => {
  const r = await svc.updateService(req.user.id, id(req), body<UpdateServiceDto>(req));
  ok(res, r.sentBackToReview ? (r.status === "PENDING_APPROVAL" ? "Service updated and sent back for review" : "Service updated and moved to drafts until your business is verified") : "Service updated successfully", r.service);
});
const setAvailability = catchAsync(async (req, res) => ok(res, "Availability updated", await svc.setAvailability(req.user.id, id(req), body<{ availability: boolean }>(req).availability)));
const submitService = catchAsync(async (req, res) => ok(res, "Service submitted for review", await svc.submitService(req.user.id, id(req))));
const deleteService = catchAsync(async (req, res) => ok(res, "Service deleted successfully", await svc.deleteService(req.user.id, id(req))));
const getOwn = catchAsync(async (req, res) => ok(res, "Service retrieved successfully", await svc.getOwn(req.user.id, id(req))));
const listOwn = catchAsync(async (req, res) => page(res, "Your services retrieved successfully", await svc.listOwn(req.user.id, parseQuery(providerServiceQuery, req.query))));
const getMyservices = catchAsync(async (req, res) => ok(res, "Your services retrieved successfully", await svc.listOwnAll(req.user.id)));

const addImages = catchAsync(async (req, res) => ok(res, "Images uploaded", await svc.addImages(req.user.id, id(req), (req.files as Express.Multer.File[] | undefined) ?? []), 201));
const removeImage = catchAsync(async (req, res) => ok(res, "Image removed", await svc.removeImage(req.user.id, id(req), String(req.params.imageId))));
const reorderImages = catchAsync(async (req, res) => ok(res, "Images reordered", await svc.reorderImages(req.user.id, id(req), body<{ imageIds: string[] }>(req).imageIds)));

/* ----------------------------------- public ----------------------------------- */
const listPublic = catchAsync(async (req, res) => page(res, "Services retrieved successfully", await pub.list(parseQuery(publicServiceQuery, req.query))));
const getPublic = catchAsync(async (req, res) => {
  const data = await pub.getPublic(id(req));
  void trackServiceView(req, id(req)); // Phase 12: analytics counter, best effort
  ok(res, "Service retrieved successfully", data);
});
const getAllServices = catchAsync(async (req, res) => ok(res, "Services retrieved successfully", await svc.listPublicLegacy(parseQuery(legacyServiceQuery, req.query))));
/** Legacy details: the owner sees their own (even a draft); everyone else only gets what is public. */
const getServiceDetails = catchAsync(async (req, res) => {
  if (req.user?.role === "PROVIDER") {
    try { return ok(res, "Service details retrieved successfully", await svc.getOwn(req.user.id, id(req))); } catch (e) { if (!(e instanceof AppError) || e.statusCode !== 404) throw e; }
  }
  ok(res, "Service details retrieved successfully", await pub.getPublic(id(req)));
});

/* --------------------------------- favourites --------------------------------- */
const addFavorite = catchAsync(async (req, res) => {
  const r = await pub.addFavorite(req.user.id, String(req.params.serviceId));
  ok(res, r.created ? "Added to favorites" : "Already in your favorites", r, r.created ? 201 : 200);
});
const removeFavorite = catchAsync(async (req, res) => ok(res, "Removed from favorites", await pub.removeFavorite(req.user.id, String(req.params.serviceId))));
const listFavorites = catchAsync(async (req, res) => page(res, "Favorites retrieved successfully", await pub.listFavorites(req.user.id, parseQuery(favoritesQuery, req.query))));
const favoriteIds = catchAsync(async (req, res) => ok(res, "Favorite ids retrieved", await pub.favoriteIds(req.user.id)));

/* ------------------------------------ admin ------------------------------------ */
const adminList = catchAsync(async (req, res) => page(res, "Services retrieved successfully", await admin.list(parseQuery(adminServiceQuery, req.query))));
const adminGet = catchAsync(async (req, res) => ok(res, "Service retrieved successfully", await admin.getById(id(req))));
const queue = catchAsync(async (req, res) => page(res, "Moderation queue retrieved successfully", await admin.queue(parseQuery(moderationQueueQuery, req.query))));

const DONE: Record<Decision, { action: string; summary: string; message: string }> = {
  approve: { action: "service.approved", summary: "Approved service", message: "Service approved and published" },
  reject: { action: "service.rejected", summary: "Rejected service", message: "Service rejected" },
  request_changes: { action: "service.changes_requested", summary: "Requested changes on service", message: "Change request sent to the provider" },
  suspend: { action: "service.suspended", summary: "Suspended service", message: "Service suspended" },
  unpublish: { action: "service.unpublished", summary: "Unpublished service", message: "Service unpublished" },
  reinstate: { action: "service.reinstated", summary: "Reinstated service", message: "Service reinstated" },
};
const decision = (d: Decision) => catchAsync(async (req, res) => {
  const reason = body<{ reason?: string }>(req).reason ?? "";
  const r = await admin.decide(id(req), d, { id: req.user.id, name: await nameOf(req.user.id) }, reason);
  await auditFromRequest(req, { action: DONE[d].action, summary: DONE[d].summary, category: "SERVICE", entityType: "Service", entityId: r.id, entityLabel: r.title, before: r.before, after: r.after, metadata: reason ? { reason } : undefined });
  ok(res, DONE[d].message, await admin.getById(r.id));
});
const feature = catchAsync(async (req, res) => {
  const r = await admin.feature(id(req), { id: req.user.id, name: await nameOf(req.user.id) }, body<{ featured?: boolean }>(req).featured);
  await auditFromRequest(req, { action: r.after.isFeatured ? "service.featured" : "service.unfeatured", summary: r.after.isFeatured ? "Featured service" : "Removed service from featured", category: "SERVICE", entityType: "Service", entityId: r.id, entityLabel: r.title, before: r.before, after: r.after });
  ok(res, r.after.isFeatured ? "Service featured" : "Service removed from featured", await admin.getById(r.id));
});
const listNotes = catchAsync(async (req, res) => ok(res, "Notes retrieved successfully", await admin.listNotes(id(req))));
const addNote = catchAsync(async (req, res) => {
  const r = await admin.addNote(id(req), { id: req.user.id, name: await nameOf(req.user.id) }, body<{ note: string }>(req).note);
  await auditFromRequest(req, { action: "service.note", summary: "Added a moderation note", category: "SERVICE", entityType: "Service", entityId: id(req), entityLabel: r.title, after: { note: r.note.note } });
  ok(res, "Note added", r.note, 201);
});

export const serviceController = {
  createService, updateService, setAvailability, submitService, deleteService, getOwn, listOwn, getMyservices, addImages, removeImage, reorderImages,
  listPublic, getPublic, getAllServices, getServiceDetails, addFavorite, removeFavorite, listFavorites, favoriteIds,
  adminList, adminGet, queue, feature, listNotes, addNote,
  approve: decision("approve"), reject: decision("reject"), requestChanges: decision("request_changes"),
  suspend: decision("suspend"), unpublish: decision("unpublish"), reinstate: decision("reinstate"),
};
