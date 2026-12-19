import { env } from "../../config/env.js";
import { enabledGateways } from "../payments/gateway/gateway.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { logger } from "../../utils/logger.js";
import { enqueueEmail } from "../notifications/outbox.js";
import { isSettingGroup, SETTING_DEFAULTS, SETTING_GROUPS, SETTING_SCHEMAS, type SettingGroup, type Settings } from "./settings.schema.js";

/**
 * In-memory cache, invalidated on every update. The short TTL is a safety net for multi-instance deployments
 * (another instance may have written the row) — a change is visible everywhere within a minute at worst.
 */
const TTL_MS = 60_000;
let cache: { at: number; value: Settings } | null = null;
export const invalidateSettingsCache = () => { cache = null; };

/** Stored value merged over the defaults, so a missing/partial row never breaks a reader. */
const load = async (): Promise<Settings> => {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.value;
  const rows = await prisma.platformSetting.findMany();
  const value = structuredClone(SETTING_DEFAULTS);
  for (const row of rows) {
    if (isSettingGroup(row.key) && row.value && typeof row.value === "object") Object.assign(value[row.key], row.value);
  }
  cache = { at: Date.now(), value };
  return value;
};

export const getAllSettings = async (): Promise<Settings> => structuredClone(await load());
/** The accessor other modules use: `(await getSetting("commission")).defaultRate`. */
export const getSetting = async <G extends SettingGroup>(group: G): Promise<Settings[G]> => structuredClone((await load())[group]);

const diff = (before: Record<string, unknown>, after: Record<string, unknown>) => {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const k of Object.keys(after)) if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) { b[k] = before[k]; a[k] = after[k]; }
  return { before: b, after: a, changed: Object.keys(a) };
};

/** Validates the patch against the group schema (after merging) and stores it. Returns the diff for the audit log. */
const update = async (group: SettingGroup, patch: Record<string, unknown>, actorId: string) => {
  const current = await getSetting(group);
  const parsed = SETTING_SCHEMAS[group].safeParse({ ...current, ...patch });
  if (!parsed.success) throw parsed.error; // → 400 via the error middleware
  const next = parsed.data as Record<string, unknown>;
  const d = diff(current as Record<string, unknown>, next);
  if (d.changed.length === 0) return { settings: next, ...d };

  await prisma.platformSetting.upsert({
    where: { key: group },
    create: { key: group, value: next as object, updatedBy: actorId },
    update: { value: next as object, updatedBy: actorId },
  });
  invalidateSettingsCache();
  return { settings: next, ...d };
};

export const platformService = { getAll: getAllSettings, update, groups: SETTING_GROUPS };

/** Public, non-sensitive slice used by the websites (maintenance banner, checkout, currency formatting). */
export const getPublicPlatform = async () => {
  const s = await load();
  return {
    name: s.general.name,
    supportEmail: s.general.supportEmail,
    currency: s.general.currency,
    language: s.general.language,
    logoUrl: s.general.logoUrl ?? null,
    /** true ⇒ a PENDING (not yet accepted) order cannot be paid — the checkout page shows "pay after the provider accepts". */
    requireProviderAccept: s.booking.requireProviderAccept,
    /** which gateway serves the online methods ("sandbox" | "stripe" | "sslcommerz") — the checkout page words its hints accordingly */
    paymentGateway: env.payments.gateway,
    /** all enabled gateways, default first — when there are several the checkout lets the customer choose */
    paymentGateways: enabledGateways(),
    paymentMethods: Object.entries(s.payments).filter(([, on]) => on).map(([k]) => k),
    maintenance: { enabled: s.maintenance.enabled, message: s.maintenance.enabled ? s.maintenance.message : "" },
  };
};

export const assertGroup = (group: string): SettingGroup => {
  if (!isSettingGroup(group)) throw new AppError(`Unknown settings group "${group}"`, 404);
  return group;
};

export const submitContactMessage = async (input: { name: string; email: string; subject: string; message: string }) => {
  const general = await getSetting("general");
  await enqueueEmail({
    to: general.supportEmail,
    subject: `[Contact] ${input.subject}`,
    body: `Name: ${input.name}\nEmail: ${input.email}\nSubject: ${input.subject}\n\n${input.message}`,
  });
  logger.info("public contact message queued", { from: input.email, subject: input.subject });
  return { queued: true };
};
