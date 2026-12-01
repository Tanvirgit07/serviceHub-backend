import type { Order, OrderEvent } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import { adminIdsFor, notify, notifyMany } from "../notifications/notify.js";

type Side = { title: string; body?: string; email?: boolean; href?: string };
type Plan = { customer?: Side; provider?: Side };

const customerHref = (o: Order) => `/account/my-orders/${o.id}`;
const providerHref = (o: Order) => `/provider/p_orders/${o.id}`;

/** Who hears about which timeline event. `actor` = who caused it, so people are never told about their own action. */
const plan = (event: OrderEvent, order: Order, service: string): Plan => {
  const ref = `${service} (${order.number})`;
  const by = event.actorRole;
  const other = (customer: Side, provider: Side): Plan => (by === "CUSTOMER" ? { provider } : by === "PROVIDER" ? { customer } : { customer, provider });
  const note = event.note ? ` ${event.note}` : "";
  switch (event.type) {
    case "created": return { customer: { title: "Booking placed", body: `${ref} was sent to the provider. We'll tell you when they respond.`, email: true }, provider: { title: "New booking request", body: `${event.actorName} booked ${ref}. Please confirm or decline.`, email: true } };
    case "confirmed": return { customer: { title: "Booking confirmed", body: `${ref} has been confirmed by the provider.${note}`, email: true } };
    case "declined": return { customer: { title: "Booking declined", body: `The provider could not take ${ref}.${note}`, email: true } };
    case "started": return { customer: { title: "Service started", body: `${ref} is now in progress.` } };
    case "completed":
    case "auto_completed": return { customer: { title: "Service completed", body: `${ref} is complete. How did it go? Leave a review.`, email: true, href: `/account/reviews?review=${order.number}` }, provider: event.type === "auto_completed" ? { title: "Order completed automatically", body: `${ref} was marked complete.` } : undefined };
    case "cancelled": return other({ title: "Booking cancelled", body: `${ref} was cancelled by the provider.${note}`, email: true }, { title: "Booking cancelled", body: `${ref} was cancelled by the customer.${note}`, email: true });
    case "expired": return { customer: { title: "Booking expired", body: `${ref} was not answered in time and has been cancelled.`, email: true }, provider: { title: "Booking request expired", body: `${ref} expired without a response.` } };
    case "no_show": return { customer: { title: "Marked as no-show", body: `${ref} was marked as a no-show.${note}` } };
    case "reschedule_requested": return other({ title: "Reschedule requested", body: `The provider asked to move ${ref}.${note}`, email: true }, { title: "Reschedule requested", body: `${event.actorName} asked to move ${ref}.${note}`, email: true });
    case "rescheduled": return other({ title: "New time confirmed", body: `The new time for ${ref} was accepted.`, email: true }, { title: "New time confirmed", body: `The new time for ${ref} was accepted.`, email: true });
    case "reschedule_rejected": return other({ title: "Reschedule declined", body: `The new time for ${ref} was declined.${note}` }, { title: "Reschedule declined", body: `The new time for ${ref} was declined.${note}` });
    case "staff_assigned": return { customer: { title: "A team member was assigned", body: `Someone has been assigned to ${ref}.` } };
    default: return {};
  }
};

/** Called after every committed timeline event. Never throws (see `notify`). */
export const notifyOrderEvent = async (order: Order, event: OrderEvent): Promise<void> => {
  if (event.internal) return;
  const service = (await prisma.service.findUnique({ where: { id: order.serviceId }, select: { title: true } }))?.title ?? "your service";
  const p = plan(event, order, service);
  if (p.customer) await notify({ userId: order.customerId, type: "BOOKING", event: `order.${event.type}`, href: customerHref(order), ...p.customer });
  if (p.provider) await notify({ userId: order.providerId, type: "BOOKING", event: `order.${event.type}`, href: providerHref(order), ...p.provider });
  if (event.type === "confirmed" || event.type === "staff_assigned") {
    const assignments = await prisma.orderStaffAssignment.findMany({
      where: { orderId: order.id },
      select: { staff: { select: { accountId: true } } },
    });
    const staffAccountIds = new Set<string>(
      assignments.map((a) => a.staff.accountId).filter((id): id is string => Boolean(id)),
    );
    if (order.assignedStaffId && staffAccountIds.size === 0) {
      const lead = await prisma.staffMember.findUnique({ where: { id: order.assignedStaffId }, select: { accountId: true } });
      if (lead?.accountId) staffAccountIds.add(lead.accountId);
    }
    for (const userId of staffAccountIds) {
      if (userId === event.actorId) continue;
      await notify({
        userId,
        type: "BOOKING",
        event: "order.staff_assigned",
        title: "New job assigned to you",
        body: `${service} (${order.number}) has been assigned to you. Open your Staff Portal for details.`,
        href: `/staff`,
      });
    }
  }
  // an admin cancelling or the system expiring is also worth a line for the operations team
  if (event.type === "no_show" || (event.type === "cancelled" && event.actorRole === "CUSTOMER" && order.status === "CANCELLED" && order.paymentStatus === "PAID")) {
    await notifyMany(await adminIdsFor("Orders"), { type: "BOOKING", event: `order.${event.type}`, title: event.type === "no_show" ? "No-show reported" : "Paid order cancelled", body: `${service} (${order.number}) — check whether a refund is due.`, href: `/orders` });
  }
};
