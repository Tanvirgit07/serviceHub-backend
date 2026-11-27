import { env } from "./env.js";
import { logger } from "../utils/logger.js";

/**
 * Optional error tracking. Without SENTRY_DSN this is a no-op (nothing leaves the server). With it, unexpected (5xx) errors are
 * reported to Sentry together with the request id, so a log line and a Sentry event can be matched. Request bodies, headers and
 * cookies are never attached: PII scrubbing is on (`sendDefaultPii: false`) and only `requestId`, method and route are tagged.
 */
type SentryLike = { init: (o: Record<string, unknown>) => void; captureException: (e: unknown, ctx?: Record<string, unknown>) => void; flush?: (ms: number) => Promise<boolean> };
let sentry: SentryLike | null = null;

export const initMonitoring = async (): Promise<void> => {
  if (!env.monitoring.sentryDsn || sentry) return;
  try {
    const mod = (await import("@sentry/node")) as unknown as SentryLike;
    mod.init({ dsn: env.monitoring.sentryDsn, environment: env.nodeEnv, release: env.monitoring.release, sendDefaultPii: false, tracesSampleRate: 0 });
    sentry = mod;
    logger.info("Error tracking enabled (Sentry)");
  } catch (e) { logger.warn("Error tracking could not start", { error: e instanceof Error ? e.message : "unknown" }); }
};

export const reportError = (err: unknown, ctx: { requestId?: string; method?: string; path?: string }) => {
  if (!sentry) return;
  try { sentry.captureException(err, { tags: { requestId: ctx.requestId, method: ctx.method, route: ctx.path } }); } catch { /* reporting must never break a request */ }
};

export const flushMonitoring = async (ms = 2000) => { try { await sentry?.flush?.(ms); } catch { /* ignore */ } };
