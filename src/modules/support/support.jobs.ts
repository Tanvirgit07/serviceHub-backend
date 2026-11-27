import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import { autoCloseResolved } from "./ticket.service.js";

export const SUPPORT_MAINTENANCE_INTERVAL_MS = 60 * 60_000;
export const AUTO_CLOSE_DAYS = 7;
let timer: NodeJS.Timeout | null = null;

/** Hourly housekeeping: resolved tickets nobody touched for a week are closed. Not started in tests (they import app.ts only). */
export const startSupportMaintenance = () => {
  if (timer || env.nodeEnv === "test") return;
  const tick = () => autoCloseResolved(AUTO_CLOSE_DAYS).then((n) => { if (n) logger.info("support: closed resolved tickets", { count: n }); }).catch((e) => logger.error("support maintenance failed", { error: e instanceof Error ? e.message : "unknown" }));
  timer = setInterval(tick, SUPPORT_MAINTENANCE_INTERVAL_MS);
  timer.unref();
  void tick();
};
export const stopSupportMaintenance = () => { if (timer) clearInterval(timer); timer = null; };
