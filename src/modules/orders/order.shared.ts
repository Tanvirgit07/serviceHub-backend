import type { Order, OrderEvent, Prisma } from "../../generated/prisma/client.js";
import type { OrderActor, OrderStatus } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";
import { isCashCodeOrder } from "../payments/cash.rules.js";
import { dayRangeUtc, localParts, type WeekdayName } from "../../utils/timezone.js";
import { DEFAULT_BUSINESS_SETTINGS, WEEK_DAYS, type BusinessSettingsValue } from "../business/business.validation.js";
import { onOrderStatusChanged } from "../payments/settle.js";
import { getSetting } from "../platform/platform.service.js";
import { notifyOrderEvent } from "./order.notify.js";
import { canTransition } from "./order.rules.js";
import { publish, publishToRole } from "../notifications/realtime.js";

export type Db = Prisma.TransactionClient | typeof prisma;

/** Free text typed by customers, providers and admins is stored as plain text (React escapes it on render). */
export const plainText = (v: string): string => stripHtml(v);
export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export interface Actor { id: string | null; name: string; role: OrderActor }
export const SYSTEM_ACTOR: Actor = { id: null, name: "ServiceHub", role: "SYSTEM" };
export const getActor = async (accountId: string, role: OrderActor): Promise<Actor> => ({
  id: accountId,
  name: (await prisma.account.findUnique({ where: { id: accountId }, select: { name: true } }))?.name ?? role.toLowerCase(),
  role,
});

/* --------------------------------- booking context --------------------------------- */
export type DayHours = { open: boolean; from: string; to: string };
export type HoursMap = Record<WeekdayName, DayHours>;

export interface BookingContext {
  timezone: string;
  platform: { cancellationHours: number; autoCompleteDays: number; maxAdvanceDays: number; requireProviderAccept: boolean; allowReschedule: boolean };
  commission: { platformFee: number; taxRate: number };
  platformPayments: Record<string, boolean>;
  business: { id: string; status: string; isAcceptingOrders: boolean; name: string };
  settings: BusinessSettingsValue;
  /** business hours with the provider's weekly override on top */
  hours: HoursMap;
  activeStaff: number;
}

const mergeSettings = (stored: unknown): BusinessSettingsValue => {
  const s = (stored ?? {}) as Partial<BusinessSettingsValue>;
  const d = DEFAULT_BUSINESS_SETTINGS;
  return {
    hours: { ...d.hours, ...(s.hours ?? {}) }, booking: { ...d.booking, ...(s.booking ?? {}) }, pricing: { ...d.pricing, ...(s.pricing ?? {}) },
    payments: { ...d.payments, ...(s.payments ?? {}) }, notifications: { ...d.notifications, ...(s.notifications ?? {}) },
  };
};

/** Everything slot generation and pricing need about one provider, read from the platform + business settings. */
export const loadBookingContext = async (providerId: string): Promise<BookingContext> => {
  const [general, platform, commission, payments, biz, availability] = await Promise.all([
    getSetting("general"), getSetting("booking"), getSetting("commission"), getSetting("payments"),
    prisma.businessProfile.findUnique({ where: { accountId: providerId }, select: { id: true, status: true, isAcceptingOrders: true, businessName: true, settings: { select: { value: true } }, _count: { select: { staff: { where: { status: "ACTIVE" } } } } } }),
    prisma.availability.findUnique({ where: { providerId } }),
  ]);
  if (!biz) throw new AppError("Provider not found", 404);
  const settings = mergeSettings(biz.settings?.value);
  const override = (availability?.weekly ?? {}) as Partial<HoursMap>;
  const hours = Object.fromEntries(WEEK_DAYS.map((d) => [d, override[d] ?? settings.hours[d]])) as HoursMap;
  return {
    timezone: general.timezone, platform, commission: { platformFee: commission.platformFee, taxRate: commission.taxRate }, platformPayments: payments,
    business: { id: biz.id, status: biz.status, isAcceptingOrders: biz.isAcceptingOrders, name: biz.businessName }, settings, hours, activeStaff: biz._count.staff,
  };
};

/** amount + platform fee + tax + travel fee. Tax = (platform tax rate + business tax percent) of the service price. */
export const computePricing = (price: number | Prisma.Decimal, ctx: Pick<BookingContext, "commission" | "settings">) => {
  const amount = round2(Number(price));
  const platformFee = round2(ctx.commission.platformFee);
  const travelFee = round2(ctx.settings.pricing.travelFee);
  const tax = round2((amount * (ctx.commission.taxRate + ctx.settings.pricing.taxPercent)) / 100);
  return { amount, platformFee, tax, travelFee, total: round2(amount + platformFee + tax + travelFee) };
};

/** `from`/`to` (calendar days in the platform timezone, inclusive) → a UTC range on scheduledAt. */
export const scheduledRange = (timezone: string, from?: string, to?: string): Prisma.DateTimeNullableFilter | undefined => {
  if (!from && !to) return undefined;
  return { ...(from ? { gte: dayRangeUtc(from, timezone).start } : {}), ...(to ? { lt: dayRangeUtc(to, timezone).end } : {}) };
};

/** Serialises concurrent bookings of one provider for the rest of the transaction (released on commit/rollback). */
export const lockProvider = (tx: Prisma.TransactionClient, providerId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`order-provider:${providerId}`}, 0))`;

/* ------------------------------------ timeline ------------------------------------ */
export const addEvent = (
  tx: Db, orderId: string, actor: Actor,
  e: { type: string; title: string; note?: string; fromStatus?: OrderStatus | null; toStatus?: OrderStatus | null; internal?: boolean },
) => tx.orderEvent.create({
  data: { orderId, actorId: actor.id, actorName: actor.name, actorRole: actor.role, type: e.type, title: e.title, note: e.note ?? "", fromStatus: e.fromStatus ?? null, toStatus: e.toStatus ?? null, internal: e.internal ?? false },
});

export interface TransitionOptions {
  type: string; title: string; note?: string;
  /** extra columns written together with the status (completedAt, cancelReason, …) */
  data?: Prisma.OrderUncheckedUpdateManyInput;
}

export const assertTransition = (from: OrderStatus, to: OrderStatus) => {
  if (!canTransition(from, to)) throw new AppError(`An order that is ${from.toLowerCase().replace("_", " ")} cannot become ${to.toLowerCase().replace("_", " ")}`, 409);
};

/**
 * The only place that changes `Order.status`. The update is conditional on the status we validated against, so
 * two concurrent decisions cannot both succeed (the loser gets 409 and nothing is written). It writes the
 * timeline event in the same transaction and calls the notification hook after the commit.
 */
export const applyTransition = async (order: Pick<Order, "id" | "status">, to: OrderStatus, actor: Actor, o: TransitionOptions): Promise<Order> => {
  assertTransition(order.status, to);
  const { updated, event } = await prisma.$transaction(async (tx) => {
    const res = await tx.order.updateMany({ where: { id: order.id, status: order.status }, data: { ...o.data, status: to } });
    if (res.count !== 1) throw new AppError("This order was just changed by someone else. Refresh and try again.", 409);
    // a pending reschedule only makes sense while the order is waiting / confirmed
    if (to !== "CONFIRMED") {
      await tx.rescheduleRequest.updateMany({ where: { orderId: order.id, status: "PENDING" }, data: { status: "REJECTED", decidedAt: new Date(), decisionNote: "The order is no longer active." } });
    }
    const event = await addEvent(tx, order.id, actor, { type: o.type, title: o.title, note: o.note, fromStatus: order.status, toStatus: to });
    // money follows the order: cash settles / earnings become withdrawable on COMPLETED, unpaid attempts close and paid orders get a refund request on CANCELLED (payments/settle.ts)
    await onOrderStatusChanged(tx, order.id, to);
    const updated = await tx.order.findUniqueOrThrow({ where: { id: order.id } });
    if (to === "COMPLETED") {
      const [svc, assignments] = await Promise.all([
        tx.service.findUnique({ where: { id: updated.serviceId }, select: { staffCommissionPercent: true } }),
        tx.orderStaffAssignment.findMany({
          where: { orderId: updated.id },
          include: { staff: { select: { id: true, businessId: true } } },
        }),
      ]);
      const team = assignments.length > 0
        ? assignments.map((a) => a.staff)
        : updated.assignedStaffId
          ? await tx.staffMember.findMany({ where: { id: updated.assignedStaffId }, select: { id: true, businessId: true } })
          : [];
      const poolPct = Number(svc?.staffCommissionPercent ?? 40);
      if (team.length > 0 && poolPct > 0) {
        const poolTotal = Number(((Number(updated.total) * poolPct) / 100).toFixed(2));
        const perStaff = Number((poolTotal / team.length).toFixed(2));
        if (perStaff > 0) {
          await tx.staffLedgerEntry.createMany({
            data: team.map((member) => ({
              staffId: member.id,
              businessId: member.businessId,
              orderId: updated.id,
              orderNumber: updated.number,
              type: "EARNING",
              amount: perStaff,
              status: "UNPAID",
              note: team.length > 1
                ? `${poolPct}% pool split equally (${team.length} staff) for ${updated.number}`
                : `${poolPct}% staff share for ${updated.number}`,
            })),
          });
        }
      }
    }
    return { updated, event };
  });
  await notifyOrderEvent(updated, event);
  return updated;
};

export const notifyAll = async (order: Order, events: OrderEvent[]) => {
  for (const e of events) await notifyOrderEvent(order, e);
  const payload = { orderId: order.id, status: order.status };
  publish(order.customerId, "order:updated", payload);
  publish(order.providerId, "order:updated", payload);
  publishToRole("ADMIN", "order:updated", payload);
};

/* ------------------------------------- includes & DTOs ------------------------------------- */
const accountPick = { select: { id: true, name: true, email: true, phone: true } } as const;
export const orderInclude = {
  service: { select: { id: true, title: true, duration: true, staffCommissionPercent: true, deletedAt: true, category: { select: { id: true, name: true } }, images: { orderBy: { sortOrder: "asc" as const }, take: 1, select: { url: true } } } },
  customer: accountPick,
  provider: { select: { id: true, name: true, phone: true, businessProfile: { select: { id: true, businessType: true, businessName: true, logoUrl: true, phone: true, city: true } } } },
  assignedStaff: { select: { id: true, name: true, role: true, phone: true, avatarUrl: true } },
  staffAssignments: { include: { staff: { select: { id: true, name: true, role: true, phone: true, avatarUrl: true } } }, orderBy: { isLead: "desc" as const } },
  reschedules: { where: { status: "PENDING" as const }, orderBy: { createdAt: "desc" as const }, take: 1 },
} satisfies Prisma.OrderInclude;
export type OrderRow = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

export const detailInclude = {
  ...orderInclude,
  events: { orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }] },
  reschedules: { orderBy: { createdAt: "desc" as const } },
} satisfies Prisma.OrderInclude;
export type DetailRow = Prisma.OrderGetPayload<{ include: typeof detailInclude }>;

type RescheduleRow = OrderRow["reschedules"][number];
export const toRescheduleDto = (r: RescheduleRow) => ({
  id: r.id, status: r.status, newScheduledAt: r.newScheduledAt, newEndsAt: r.newEndsAt, newSlot: r.newSlot, note: r.note,
  decidedAt: r.decidedAt, decisionNote: r.decisionNote, createdAt: r.createdAt,
});

/** One shape for the three apps (customer, provider and admin all read the same fields). */
export const toOrderDto = (o: OrderRow, timezone: string) => ({
  id: o.id,
  number: o.number,
  status: o.status,
  paymentStatus: o.paymentStatus,
  paymentMethod: o.paymentMethod,
  /** how the customer actually paid, as the gateway reports it (display only) */
  paymentChannel: o.paymentChannel,
  /** true ⇒ the provider must enter the customer's 4-digit code to complete this cash job (the code itself is only ever sent to the customer) */
  completionCodeRequired: isCashCodeOrder(o),
  scheduledAt: o.scheduledAt,
  endsAt: o.endsAt,
  /** calendar day of the booking in the platform timezone (YYYY-MM-DD) — handy for calendars */
  date: o.scheduledAt ? localParts(o.scheduledAt, timezone).date : null,
  slot: o.slot,
  durationMinutes: o.durationMinutes,
  service: { id: o.service.id, title: o.service.title, staffCommissionPercent: Number(o.service.staffCommissionPercent), image: o.service.images[0]?.url ?? null, category: o.service.category },
  provider: {
    id: o.provider.id,
    businessId: o.provider.businessProfile?.id ?? null,
    businessType: o.provider.businessProfile?.businessType ?? "INDIVIDUAL",
    name: o.provider.businessProfile?.businessName ?? o.provider.name,
    logoUrl: o.provider.businessProfile?.logoUrl ?? null,
    phone: o.provider.businessProfile?.phone ?? o.provider.phone,
    city: o.provider.businessProfile?.city ?? null,
  },
  customer: { id: o.customer.id, name: o.customer.name, email: o.customer.email, phone: o.customer.phone },
  address: o.addressSnapshot,
  notes: o.notes,
  amount: Number(o.amount),
  platformFee: Number(o.platformFee),
  tax: Number(o.tax),
  travelFee: Number(o.travelFee),
  total: Number(o.total),
  assignedStaff: o.assignedStaff,
  assignedTeam: o.staffAssignments.length > 0
    ? o.staffAssignments.map((a) => ({ ...a.staff, isLead: a.isLead }))
    : o.assignedStaff
      ? [{ ...o.assignedStaff, isLead: true }]
      : [],
  startedAt: o.startedAt,
  completedAt: o.completedAt,
  cancelledAt: o.cancelledAt,
  cancelledBy: o.cancelledBy,
  cancelReason: o.cancelReason,
  lateCancellation: o.lateCancellation,
  pendingReschedule: o.reschedules[0] ? toRescheduleDto(o.reschedules[0]) : null,
  createdAt: o.createdAt,
  updatedAt: o.updatedAt,
});

export const toEventDto = (e: DetailRow["events"][number]) => ({
  id: e.id, type: e.type, title: e.title, note: e.note, actor: { id: e.actorId, name: e.actorName, role: e.actorRole },
  fromStatus: e.fromStatus, toStatus: e.toStatus, internal: e.internal, createdAt: e.createdAt,
});

/** Detail = list shape + timeline + reschedule history. Internal events (admin notes) only for admins. */
export const toDetailDto = (o: DetailRow, timezone: string, admin = false) => ({
  ...toOrderDto({ ...o, reschedules: o.reschedules.filter((r) => r.status === "PENDING").slice(0, 1) }, timezone),
  events: o.events.filter((e) => admin || !e.internal).map(toEventDto),
  reschedules: o.reschedules.map(toRescheduleDto),
});
