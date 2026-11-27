import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { localParts } from "../../utils/timezone.js";
import { WEEK_DAYS } from "../business/business.validation.js";
import { getSetting } from "../platform/platform.service.js";
import { loadBookingContext, orderInclude, plainText, scheduledRange, toOrderDto, type HoursMap } from "./order.shared.js";

export type WeeklyOverride = Partial<HoursMap>;
export interface BlockedDateInput { date: string; reason: string }

const toBlockedDto = (b: { id: string; date: string; reason: string; createdAt: Date }) => ({ id: b.id, date: b.date, reason: b.reason, createdAt: b.createdAt });

const view = async (providerId: string) => {
  const [ctx, availability, blocked] = await Promise.all([
    loadBookingContext(providerId),
    prisma.availability.findUnique({ where: { providerId } }),
    prisma.blockedDate.findMany({ where: { providerId }, orderBy: { date: "asc" } }),
  ]);
  return {
    timezone: ctx.timezone,
    /** what customers actually get: business hours with the override applied */
    hours: ctx.hours,
    /** only the weekdays the provider overrides */
    override: (availability?.weekly ?? {}) as WeeklyOverride,
    blockedDates: blocked.map(toBlockedDto),
  };
};

const todayIn = async () => localParts(new Date(), (await getSetting("general")).timezone).date;

const assertNotPast = async (dates: string[]) => {
  const today = await todayIn();
  if (dates.some((d) => d < today)) throw new AppError("A blocked date cannot be in the past", 400);
};

/** PUT: `override` replaces the whole weekly override ({} clears it); `blockedDates`, when sent, replaces every blocked date. */
const save = async (providerId: string, input: { override?: WeeklyOverride; blockedDates?: BlockedDateInput[] }) => {
  if (input.blockedDates) {
    const seen = new Set(input.blockedDates.map((b) => b.date));
    if (seen.size !== input.blockedDates.length) throw new AppError("Each date can only be listed once", 400);
    await assertNotPast(input.blockedDates.map((b) => b.date));
  }
  await prisma.$transaction(async (tx) => {
    if (input.override) {
      const weekly = Object.fromEntries(WEEK_DAYS.filter((d) => input.override![d]).map((d) => [d, input.override![d]])) as Prisma.InputJsonObject;
      await tx.availability.upsert({ where: { providerId }, create: { providerId, weekly }, update: { weekly } });
    }
    if (input.blockedDates) {
      await tx.blockedDate.deleteMany({ where: { providerId } });
      if (input.blockedDates.length) await tx.blockedDate.createMany({ data: input.blockedDates.map((b) => ({ providerId, date: b.date, reason: plainText(b.reason) })) });
    }
  });
  return view(providerId);
};

const addBlockedDate = async (providerId: string, input: BlockedDateInput) => {
  await assertNotPast([input.date]);
  if (await prisma.blockedDate.findUnique({ where: { providerId_date: { providerId, date: input.date } }, select: { id: true } })) throw new AppError("This date is already blocked", 409);
  return toBlockedDto(await prisma.blockedDate.create({ data: { providerId, date: input.date, reason: plainText(input.reason) } }));
};

const removeBlockedDate = async (providerId: string, id: string) => {
  const res = await prisma.blockedDate.deleteMany({ where: { id, providerId } }); // ownership is part of the query
  if (res.count !== 1) throw new AppError("Blocked date not found", 404);
};

export const MAX_CALENDAR_DAYS = 62;

/** Orders (without cancelled ones) for `from`..`to` (inclusive calendar days) + that provider's blocked dates (none when `blockedFor` is null). `where` limits whose orders. */
export const calendar = async (where: Prisma.OrderWhereInput, blockedFor: string | null, from: string, to: string) => {
  const { timezone } = await getSetting("general");
  const rows = await prisma.order.findMany({
    where: { AND: [where, { status: { not: "CANCELLED" }, scheduledAt: scheduledRange(timezone, from, to) }] },
    include: orderInclude, orderBy: [{ scheduledAt: "asc" }, { id: "asc" }],
  });
  const blocked = blockedFor ? await prisma.blockedDate.findMany({ where: { providerId: blockedFor, date: { gte: from, lte: to } }, orderBy: { date: "asc" } }) : [];
  return { from, to, timezone, orders: rows.map((r) => toOrderDto(r, timezone)), blockedDates: blocked.map(toBlockedDto) };
};

export const orderAvailabilityService = { view, save, addBlockedDate, removeBlockedDate, calendar };
