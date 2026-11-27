import { prisma } from "../../config/prisma.js";
import { notify, notifyAdmins, notifyMany } from "../notifications/notify.js";

const hrefFor = (role: "CUSTOMER" | "PROVIDER", ticketNumber: string) => (role === "CUSTOMER" ? `/account/support/${ticketNumber}` : `/provider/p_support/${ticketNumber}`);

export const notifyTicketCreated = async (t: { number: string; subject: string; requesterRole: string }) =>
  notifyAdmins("Support", { type: "SYSTEM", event: "ticket.created", title: "New support ticket", body: `${t.number}: ${t.subject}`, href: `/support/${t.number}` });

/** The requester wrote again: the assignee hears about it (everyone with Support access when nobody is assigned). */
export const notifyTicketRequesterReply = async (t: { number: string; subject: string; assigneeId: string | null }) => {
  if (t.assigneeId) await notify({ userId: t.assigneeId, type: "SYSTEM", event: "ticket.reply", title: "Customer replied", body: `${t.number}: ${t.subject}`, href: `/support/${t.number}` });
  else await notifyAdmins("Support", { type: "SYSTEM", event: "ticket.reply", title: "New reply on an unassigned ticket", body: `${t.number}: ${t.subject}`, href: `/support/${t.number}` });
};

export const notifyTicketStaffReply = async (t: { number: string; subject: string; requesterId: string; requesterRole: string }, status: string) =>
  notify({
    userId: t.requesterId, type: "SYSTEM", event: status === "RESOLVED" ? "ticket.resolved" : "ticket.reply", email: true,
    title: status === "RESOLVED" ? "Your ticket was resolved" : "Support replied to your ticket", body: `${t.number}: ${t.subject}`, href: hrefFor(t.requesterRole as "CUSTOMER" | "PROVIDER", t.number),
  });

export const notifyTicketAssigned = async (adminId: string, t: { number: string; subject: string }) =>
  notify({ userId: adminId, type: "SYSTEM", event: "ticket.assigned", title: "Ticket assigned to you", body: `${t.number}: ${t.subject}`, href: `/support/${t.number}` });

/* ------------------------------------------------------ disputes ------------------------------------------------------ */
const disputeHref = (role: "CUSTOMER" | "PROVIDER", id: string) => (role === "CUSTOMER" ? `/account/disputes/${id}` : `/provider/p_support/disputes/${id}`);

export const notifyDisputeOpened = async (d: { id: string; number: string; customerId: string; providerId: string; raisedByRole: string }, orderNumber: string) => {
  const other = d.raisedByRole === "CUSTOMER" ? "PROVIDER" : "CUSTOMER";
  await notify({ userId: other === "PROVIDER" ? d.providerId : d.customerId, type: "SYSTEM", event: "dispute.opened", email: true, title: "A dispute was opened on your order", body: `${d.number} for order ${orderNumber}. Please add your side.`, href: disputeHref(other, d.id) });
  await notifyAdmins("Disputes", { type: "SYSTEM", event: "dispute.opened", title: "New dispute", body: `${d.number} for order ${orderNumber}`, href: `/disputes/${d.id}` });
};

export const notifyDisputeParty = async (d: { id: string; number: string; customerId: string; providerId: string }, from: "CUSTOMER" | "PROVIDER" | "ADMIN", to: "CUSTOMER" | "PROVIDER" | null, title: string) => {
  const targets: { id: string; role: "CUSTOMER" | "PROVIDER" }[] = [];
  if (from !== "CUSTOMER" && (to === null || to === "CUSTOMER")) targets.push({ id: d.customerId, role: "CUSTOMER" });
  if (from !== "PROVIDER" && (to === null || to === "PROVIDER")) targets.push({ id: d.providerId, role: "PROVIDER" });
  for (const t of targets) await notify({ userId: t.id, type: "SYSTEM", event: "dispute.message", title, body: d.number, href: disputeHref(t.role, d.id) });
};

export const notifyDisputeAdmins = async (d: { id: string; number: string; assigneeId: string | null }, title: string) =>
  d.assigneeId
    ? notify({ userId: d.assigneeId, type: "SYSTEM", event: "dispute.activity", title, body: d.number, href: `/disputes/${d.id}` })
    : notifyAdmins("Disputes", { type: "SYSTEM", event: "dispute.activity", title, body: d.number, href: `/disputes/${d.id}` });

export const notifyDisputeResolved = async (d: { id: string; number: string; customerId: string; providerId: string }, summary: string) => {
  await notifyMany([d.customerId], { type: "SYSTEM", event: "dispute.resolved", email: true, title: "Dispute resolved", body: `${d.number}: ${summary}`, href: disputeHref("CUSTOMER", d.id) });
  await notifyMany([d.providerId], { type: "SYSTEM", event: "dispute.resolved", email: true, title: "Dispute resolved", body: `${d.number}: ${summary}`, href: disputeHref("PROVIDER", d.id) });
};

export const loadTicketBrief = (id: string) => prisma.ticket.findUnique({ where: { id }, select: { number: true, subject: true, requesterId: true, requesterRole: true, assigneeId: true } });
