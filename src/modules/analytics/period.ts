import { Prisma } from "../../generated/prisma/client.js";
import { getSetting } from "../platform/platform.service.js";
import { addDays, daysBetween, localParts, zonedToUtc } from "../../utils/timezone.js";

export const RANGES = ["7d", "30d", "90d", "12m"] as const;
export type Range = (typeof RANGES)[number];
export const RANGE_LABEL: Record<Range, string> = { "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days", "12m": "Last 12 months" };
export type Unit = "day" | "week" | "month";

export interface Period {
  range: Range; timezone: string; unit: Unit;
  /** [from, to) instants of this period and of the one right before it (same length) */
  from: Date; to: Date; prevFrom: Date; prevTo: Date;
  /** local calendar days (platform timezone) the period starts and ends on, inclusive */
  fromDay: string; toDay: string;
  /** every bucket key of the period in order (local `YYYY-MM-DD` of the bucket start, or `YYYY-MM` for months) with a label */
  buckets: { key: string; label: string }[];
}

const monthKey = (day: string) => day.slice(0, 7);
const addMonths = (month: string, n: number) => { const [y, m] = month.split("-").map(Number) as [number, number]; const d = new Date(Date.UTC(y, m - 1 + n, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`; };
const monthLabel = (key: string) => new Date(`${key}-01T12:00:00Z`).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
const dayLabel = (day: string, short: boolean) => (short ? new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" }) : day.slice(5).replace("-", "/"));
/** Monday of the week that contains `day` */
const weekStart = (day: string) => { const dow = (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7; return addDays(day, -dow); };

/** Everything a dashboard needs to bucket time: the period, the previous one and the bucket grid, all in the platform timezone. */
export const buildPeriod = async (range: Range, now = new Date()): Promise<Period> => {
  const { timezone } = await getSetting("general");
  const today = localParts(now, timezone).date;
  let fromDay: string; let unit: Unit;
  if (range === "12m") { unit = "month"; fromDay = `${addMonths(monthKey(today), -11)}-01`; }
  else if (range === "90d") { unit = "week"; fromDay = weekStart(addDays(today, -89)); }
  else { unit = "day"; fromDay = addDays(today, range === "7d" ? -6 : -29); }
  const toDay = today;
  const from = zonedToUtc(fromDay, "00:00", timezone);
  const to = zonedToUtc(addDays(today, 1), "00:00", timezone);
  const spanDays = daysBetween(fromDay, addDays(today, 1));
  const prevFrom = zonedToUtc(addDays(fromDay, -spanDays), "00:00", timezone);
  const buckets: Period["buckets"] = [];
  if (unit === "month") for (let m = monthKey(fromDay); m <= monthKey(today); m = addMonths(m, 1)) buckets.push({ key: m, label: monthLabel(m) });
  else if (unit === "week") for (let d = fromDay; d <= today; d = addDays(d, 7)) buckets.push({ key: d, label: dayLabel(d, false) });
  else for (let d = fromDay; d <= today; d = addDays(d, 1)) buckets.push({ key: d, label: dayLabel(d, range === "7d") });
  return { range, timezone, unit, from, to, prevFrom, prevTo: from, fromDay, toDay, buckets };
};

/** SQL expression turning a stored UTC timestamp column into the bucket key for `unit` in the platform timezone (use `GROUP BY 1`). */
export const bucketKeySql = (column: string, unit: Unit, tz: string): Prisma.Sql => {
  const local = Prisma.sql`(${Prisma.raw(column)} AT TIME ZONE 'UTC') AT TIME ZONE ${tz}`;
  return unit === "month" ? Prisma.sql`to_char(${local}, 'YYYY-MM')` : unit === "week" ? Prisma.sql`to_char(date_trunc('week', ${local}), 'YYYY-MM-DD')` : Prisma.sql`to_char(${local}, 'YYYY-MM-DD')`;
};

export const pctChange = (now: number, before: number) => (before === 0 ? (now === 0 ? 0 : 100) : Math.round(((now - before) / before) * 1000) / 10);
export const round1 = (n: number) => Math.round(n * 10) / 10;
export const round2 = (n: number) => Math.round(n * 100) / 100;
