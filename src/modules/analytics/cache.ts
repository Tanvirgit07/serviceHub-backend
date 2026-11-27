import { env } from "../../config/env.js";

const store = new Map<string, { at: number; value: unknown }>();
const MAX_ENTRIES = 500;

/**
 * Tiny in-process cache for heavy aggregate queries (dashboards are opened far more often than their numbers change).
 * `ttlMs` of 0 — and always in tests — disables it. A cache is per API process: with several instances each keeps its own copy,
 * which is fine for numbers that may be a minute old. In-flight computations are shared so a burst of identical requests runs the query once.
 */
const inflight = new Map<string, Promise<unknown>>();
export const cached = async <T>(key: string, ttlMs: number, compute: () => Promise<T>): Promise<T> => {
  if (ttlMs <= 0 || env.nodeEnv === "test") return compute();
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
  const running = inflight.get(key);
  if (running) return running as Promise<T>;
  const p = compute().then((value) => {
    if (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value as string);
    store.set(key, { at: Date.now(), value });
    return value;
  }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
};
export const clearCache = () => { store.clear(); inflight.clear(); };
