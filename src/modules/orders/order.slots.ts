import AppError from "../../errors/AppError.js";
import { daysBetween, dayRangeUtc, hhmmOf, localParts, minutesOf, weekdayOf, zonedToUtc } from "../../utils/timezone.js";
import { BOOKING_STATUSES } from "./order.rules.js";
import type { BookingContext, Db } from "./order.shared.js";

export const DEFAULT_DURATION_MINUTES = 60;

export type SlotReason = "min_notice" | "too_far" | "blocked" | "day_full" | "booked";
export interface Slot { start: string; end: string; label: string; available: boolean; reason?: SlotReason }

export const SLOT_REASON_TEXT: Record<SlotReason, string> = {
  min_notice: "This time is too soon — the provider needs more notice",
  too_far: "This date is too far in the future",
  blocked: "The provider is not available on this date",
  day_full: "The provider is fully booked on this day",
  booked: "This time was just taken. Please choose another slot",
};

const minutes = (n: number) => n * 60_000;

/**
 * Slots of ONE calendar day (platform timezone) for a service.
 *  - grid: opening hours of that weekday (provider override ▶ business hours); a slot is `duration` long and the next
 *    one starts `bufferMinutes` after it ends, so the grid itself never violates the buffer
 *  - unavailable (with a reason): too soon (`minNoticeHours`, also the past), beyond `maxAdvanceDays`, blocked date,
 *    `maxPerDay` reached, or overlapping another booking (± buffer) when no staff capacity is left
 *  - capacity = number of ACTIVE staff members (at least 1): that many jobs may overlap
 * A closed weekday has no slots. `excludeOrderId` ignores one booking (used when rescheduling it).
 */
export const buildSlots = async (
  db: Db,
  p: { providerId: string; durationMinutes: number | null; date: string; ctx: BookingContext; now?: Date; excludeOrderId?: string },
): Promise<Slot[]> => {
  const { ctx, date } = p;
  const now = p.now ?? new Date();
  const day = ctx.hours[weekdayOf(date)];
  if (!day.open) return [];

  const duration = p.durationMinutes ?? DEFAULT_DURATION_MINUTES;
  const buffer = ctx.settings.booking.bufferMinutes;
  const from = minutesOf(day.from);
  const to = minutesOf(day.to);
  const range = dayRangeUtc(date, ctx.timezone);

  const [existing, blocked] = await Promise.all([
    db.order.findMany({
      where: {
        providerId: p.providerId, status: { in: [...BOOKING_STATUSES] }, ...(p.excludeOrderId ? { id: { not: p.excludeOrderId } } : {}),
        scheduledAt: { lt: new Date(range.end.getTime() + minutes(buffer)) }, endsAt: { gt: new Date(range.start.getTime() - minutes(buffer)) },
      },
      select: { scheduledAt: true, endsAt: true },
    }),
    db.blockedDate.findUnique({ where: { providerId_date: { providerId: p.providerId, date } }, select: { id: true } }),
  ]);
  const capacity = Math.max(1, ctx.activeStaff);
  const bookedToday = existing.filter((o) => o.scheduledAt! >= range.start && o.scheduledAt! < range.end).length;
  const today = localParts(now, ctx.timezone).date;
  const tooFar = daysBetween(today, date) > ctx.platform.maxAdvanceDays;
  const earliest = now.getTime() + minutes(ctx.settings.booking.minNoticeHours * 60);

  const slots: Slot[] = [];
  for (let t = from; t + duration <= to; t += duration + buffer) {
    const start = zonedToUtc(date, hhmmOf(t), ctx.timezone);
    const end = new Date(start.getTime() + minutes(duration));
    const overlapping = existing.filter((o) => start.getTime() < o.endsAt!.getTime() + minutes(buffer) && end.getTime() > o.scheduledAt!.getTime() - minutes(buffer)).length;
    const reason: SlotReason | undefined = tooFar ? "too_far"
      : start.getTime() < earliest ? "min_notice"
      : blocked ? "blocked"
      : bookedToday >= ctx.settings.booking.maxPerDay ? "day_full"
      : overlapping >= capacity ? "booked"
      : undefined;
    slots.push({ start: start.toISOString(), end: end.toISOString(), label: `${hhmmOf(t)} – ${hhmmOf(t + duration)}`, available: !reason, ...(reason ? { reason } : {}) });
  }
  return slots;
};

/** The slot a booking/reschedule asks for must be one of the generated slots AND still available. Call inside the provider lock. */
export const assertSlotBookable = async (
  db: Db,
  p: { providerId: string; durationMinutes: number | null; scheduledAt: Date; ctx: BookingContext; excludeOrderId?: string; now?: Date },
): Promise<Slot> => {
  const date = localParts(p.scheduledAt, p.ctx.timezone).date;
  const slots = await buildSlots(db, { providerId: p.providerId, durationMinutes: p.durationMinutes, date, ctx: p.ctx, excludeOrderId: p.excludeOrderId, now: p.now });
  const slot = slots.find((s) => s.start === p.scheduledAt.toISOString());
  if (!slot) throw new AppError("That time is not one of the provider's slots. Pick a slot from the list", 400);
  if (!slot.available) throw new AppError(SLOT_REASON_TEXT[slot.reason!], 409);
  return slot;
};

