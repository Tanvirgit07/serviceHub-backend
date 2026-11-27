import type { Request } from "express";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { auditFromRequest } from "../../utils/audit.js";
import catchAsync from "../../utils/catchAsync.js";
import { assertUploadConfigured } from "../../utils/cloudinaryGuard.js";
import { parseQuery } from "../../utils/parseQuery.js";
import sendResponse from "../../utils/sendResponse.js";
import { cannedService } from "./canned.service.js";
import { disputeService } from "./dispute.service.js";
import { adminDisputeQuery, adminTicketQuery, myDisputeQuery, myTicketQuery } from "./support.validation.js";
import { ticketService } from "./ticket.service.js";

const id = (req: Request) => String(req.params.id);
type Res = Parameters<typeof sendResponse>[0];
const ok = (res: Res, message: string, data?: unknown, statusCode = 200) => sendResponse(res, { statusCode, message, data: data as never });
const page = (res: Res, message: string, r: { items: unknown; meta: unknown }) => sendResponse(res, { statusCode: 200, message, data: r.items as never, meta: r.meta as never });
const party = (req: Request) => ({ id: req.user.id, role: req.user.role as "CUSTOMER" | "PROVIDER" });
const admin = async (req: Request) => ({ id: req.user.id, name: (await prisma.account.findUnique({ where: { id: req.user.id }, select: { name: true } }))?.name ?? "Support" });

/* tickets — requester */
const createTicket = catchAsync(async (req, res) => ok(res, "Your ticket was submitted. We'll reply as soon as we can", await ticketService.create(party(req), req.body), 201));
const myTickets = catchAsync(async (req, res) => page(res, "Tickets retrieved successfully", await ticketService.listMine(party(req), parseQuery(myTicketQuery, req.query))));
const getTicket = catchAsync(async (req, res) => ok(res, "Ticket retrieved successfully", await ticketService.getMine(party(req), id(req))));
const replyTicket = catchAsync(async (req, res) => ok(res, "Reply sent", await ticketService.reply(party(req), id(req), req.body), 201));
const closeTicket = catchAsync(async (req, res) => ok(res, "Ticket closed", await ticketService.close(party(req), id(req), req.body.csat)));
/** POST /tickets/attachments — upload one file, get back `{ url, name }` to put into a ticket message. */
const uploadAttachment = catchAsync(async (req, res) => {
  if (!req.file) throw new AppError("Choose a file to upload (PDF, JPG, PNG or WEBP)", 400);
  assertUploadConfigured();
  const { uploadDocument } = await import("../../utils/documentUpload.js");
  const up = await uploadDocument(req.file, "servicehub/support");
  ok(res, "File uploaded", { url: up.url, name: (up.originalName || req.file.originalname).slice(0, 150) }, 201);
});

/* tickets — admin */
const adminTickets = catchAsync(async (req, res) => page(res, "Tickets retrieved successfully", await ticketService.list({ id: req.user.id }, parseQuery(adminTicketQuery, req.query))));
const adminTicket = catchAsync(async (req, res) => ok(res, "Ticket retrieved successfully", await ticketService.adminGet(id(req))));
const assignTicket = catchAsync(async (req, res) => {
  const r = await ticketService.assign(id(req), req.body.assigneeId);
  await auditFromRequest(req, { action: "ticket.assign", category: "OTHER", entityType: "Ticket", entityId: r.ticket.id, entityLabel: r.number, before: r.before, after: r.after });
  ok(res, req.body.assigneeId ? "Ticket assigned" : "Ticket unassigned", r.ticket);
});
const ticketStatus = catchAsync(async (req, res) => {
  const r = await ticketService.setStatus(id(req), req.body.status);
  await auditFromRequest(req, { action: "ticket.status", category: "OTHER", entityType: "Ticket", entityId: r.ticket.id, entityLabel: r.number, before: r.before, after: r.after });
  ok(res, "Ticket status updated", r.ticket);
});
const ticketPriority = catchAsync(async (req, res) => {
  const r = await ticketService.setPriority(id(req), req.body.priority);
  await auditFromRequest(req, { action: "ticket.priority", category: "OTHER", entityType: "Ticket", entityId: r.ticket.id, entityLabel: r.number, before: r.before, after: r.after });
  ok(res, "Priority updated", r.ticket);
});
const staffReply = catchAsync(async (req, res) => {
  const r = await ticketService.staffReply(await admin(req), id(req), req.body);
  ok(res, r.internal ? "Internal note added" : "Reply sent", r.ticket, 201);
});

/* canned replies */
const cannedList = catchAsync(async (_req, res) => ok(res, "Canned replies retrieved successfully", await cannedService.list()));
const cannedCreate = catchAsync(async (req, res) => {
  const r = await cannedService.create(req.user.id, req.body);
  await auditFromRequest(req, { action: "canned_reply.create", category: "OTHER", entityType: "CannedReply", entityId: r.id, entityLabel: r.label });
  ok(res, "Canned reply created", r, 201);
});
const cannedUpdate = catchAsync(async (req, res) => {
  const r = await cannedService.update(id(req), req.body);
  await auditFromRequest(req, { action: "canned_reply.update", category: "OTHER", entityType: "CannedReply", entityId: id(req), entityLabel: r.after.label, before: { label: r.before.label }, after: { label: r.after.label } });
  ok(res, "Canned reply updated", r.after);
});
const cannedDelete = catchAsync(async (req, res) => {
  const r = await cannedService.remove(id(req));
  await auditFromRequest(req, { action: "canned_reply.delete", category: "OTHER", entityType: "CannedReply", entityId: r.id, entityLabel: r.label });
  ok(res, "Canned reply deleted");
});

/* disputes — parties */
const openDispute = catchAsync(async (req, res) => ok(res, "Dispute opened. Our team will review it", await disputeService.open(party(req), id(req), req.body), 201));
const myDisputes = catchAsync(async (req, res) => page(res, "Disputes retrieved successfully", await disputeService.listMine(party(req), parseQuery(myDisputeQuery, req.query))));
const getDispute = catchAsync(async (req, res) => ok(res, "Dispute retrieved successfully", await disputeService.getForParty(party(req), id(req))));
const disputeMessage = catchAsync(async (req, res) => ok(res, "Message sent", await disputeService.partyMessage(party(req), id(req), req.body.body), 201));
const disputeEvidence = catchAsync(async (req, res) => ok(res, "Evidence added", await disputeService.addEvidence(party(req), id(req), req.file), 201));

/* disputes — admin */
const adminDisputes = catchAsync(async (req, res) => page(res, "Disputes retrieved successfully", await disputeService.list({ id: req.user.id }, parseQuery(adminDisputeQuery, req.query))));
const adminDispute = catchAsync(async (req, res) => ok(res, "Dispute retrieved successfully", await disputeService.adminGet(id(req))));
const disputeAssign = catchAsync(async (req, res) => {
  const r = await disputeService.assign(await admin(req), id(req), req.body.assigneeId);
  await auditFromRequest(req, { action: "dispute.assign", category: "OTHER", entityType: "Dispute", entityId: r.dispute.id, entityLabel: r.number, before: r.before, after: r.after });
  ok(res, req.body.assigneeId ? "Dispute assigned" : "Dispute unassigned", r.dispute);
});
const disputePriority = catchAsync(async (req, res) => {
  const r = await disputeService.setPriority(id(req), req.body.priority);
  await auditFromRequest(req, { action: "dispute.priority", category: "OTHER", entityType: "Dispute", entityId: r.dispute.id, entityLabel: r.number, before: r.before, after: r.after });
  ok(res, "Priority updated", r.dispute);
});
const adminDisputeMessage = catchAsync(async (req, res) => {
  const r = await disputeService.adminMessage(await admin(req), id(req), req.body);
  ok(res, r.internal ? "Internal note added" : "Message sent", r.dispute, 201);
});
const disputeEscalate = catchAsync(async (req, res) => {
  const r = await disputeService.escalate(await admin(req), id(req), req.body.note);
  await auditFromRequest(req, { action: "dispute.escalate", category: "OTHER", entityType: "Dispute", entityId: r.dispute.id, entityLabel: r.number, before: r.before, after: r.after });
  ok(res, "Dispute escalated", r.dispute);
});
const disputeResolve = catchAsync(async (req, res) => {
  const r = await disputeService.resolve(await admin(req), id(req), req.body);
  await auditFromRequest(req, { action: "dispute.resolve", category: "FINANCE", entityType: "Dispute", entityId: r.dispute.id, entityLabel: r.number, before: r.before, after: r.after, summary: `Resolved dispute ${r.number} (${req.body.resolution.toLowerCase().replace("_", " ")})` });
  ok(res, "Dispute resolved", r.dispute);
});

export const supportController = {
  createTicket, myTickets, getTicket, replyTicket, closeTicket, uploadAttachment,
  adminTickets, adminTicket, assignTicket, ticketStatus, ticketPriority, staffReply, cannedList, cannedCreate, cannedUpdate, cannedDelete,
  openDispute, myDisputes, getDispute, disputeMessage, disputeEvidence,
  adminDisputes, adminDispute, disputeAssign, disputePriority, adminDisputeMessage, disputeEscalate, disputeResolve,
};
