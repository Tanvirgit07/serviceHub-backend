/**
 * Wall-clock helpers for the platform timezone (`general.timezone`). Orders store UTC instants; business hours,
 * blocked dates and "which day is this booking on" are all interpreted in the platform timezone.
 * Built on Intl, so DST (Europe/London) is handled; no extra dependency.
 */
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
export type WeekdayName = (typeof WEEKDAYS)[number];

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const isValidDate = (date: string): boolean => {
  if (!DATE_RE.test(date)) return false;
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

const formatters = new Map<string, Intl.DateTimeFormat>();
const formatter = (tz: string) => {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formatters.set(tz, f);
  }
  return f;
};

const partsOf = (instant: Date, tz: string) => {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(instant)) if (part.type !== "literal") p[part.type] = Number(part.value);
  return p as Record<"year" | "month" | "day" | "hour" | "minute" | "second", number>;
};

/** Offset of `tz` from UTC at that instant, in milliseconds. */
const offsetMs = (instant: Date, tz: string): number => {
  const p = partsOf(instant, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instant.getTime() / 1000) * 1000;
};

/** UTC instant of "YYYY-MM-DD" + "HH:mm" on the wall clock of `tz`. */
export const zonedToUtc = (date: string, hhmm: string, tz: string): Date => {
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const [h, mi] = hhmm.split(":").map(Number) as [number, number];
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const first = naive - offsetMs(new Date(naive), tz);
  return new Date(naive - offsetMs(new Date(first), tz));
};

const pad = (n: number) => String(n).padStart(2, "0");

/** The wall clock of `tz` at that instant: calendar day, "HH:mm" and weekday name. */
export const localParts = (instant: Date, tz: string) => {
  const p = partsOf(instant, tz);
  const date = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  return { date, time: `${pad(p.hour)}:${pad(p.minute)}`, weekday: WEEKDAYS[new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()] as WeekdayName };
};

export const weekdayOf = (date: string): WeekdayName => WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()] as WeekdayName;

export const addDays = (date: string, days: number): string => {
  const t = new Date(`${date}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
};

export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** [start, end) of a calendar day on the wall clock of `tz`, as UTC instants. */
export const dayRangeUtc = (date: string, tz: string) => ({ start: zonedToUtc(date, "00:00", tz), end: zonedToUtc(addDays(date, 1), "00:00", tz) });

export const minutesOf = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
export const hhmmOf = (minutes: number): string => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
