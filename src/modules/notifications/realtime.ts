import type { Response } from "express";

/**
 * Realtime delivery of events to a signed-in user (the bell and the chat). The default hub keeps the open
 * Server-Sent-Events connections in memory, which is right for ONE API process. Running several instances needs a shared
 * bus (e.g. Redis pub/sub): implement `RealtimeHub` with it and call `setRealtimeHub()` at start-up — nothing else changes.
 */
export interface RealtimeHub {
  publish(userId: string, event: string, data: unknown): void;
}

export type RealtimeEvent =
  | "notification"
  | "message"
  | "read"
  | "unread"
  | "order:updated"
  | "service_request:created"
  | "service_request:offer"
  | "service_request:accepted"
  | "dispute:updated"
  | "ticket:updated"
  | "team:message"
  | "team:read"
  | "team:unread";

const MAX_CONNECTIONS_PER_USER = 5;
const HEARTBEAT_MS = 25_000;

class MemorySseHub implements RealtimeHub {
  private readonly clients = new Map<string, Set<Response>>();

  publish(userId: string, event: string, data: unknown) {
    const set = this.clients.get(userId);
    if (!set) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of set) res.write(frame);
  }

  /** Opens the stream for one connection; returns nothing, the response is kept open until the client goes away. */
  attach(userId: string, res: Response) {
    res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    res.write("retry: 5000\n\n");

    const set = this.clients.get(userId) ?? new Set<Response>();
    this.clients.set(userId, set);
    // a user with many tabs gets the newest few; the oldest connection is closed
    while (set.size >= MAX_CONNECTIONS_PER_USER) { const oldest = set.values().next().value as Response; set.delete(oldest); oldest.end(); }
    set.add(res);

    const beat = setInterval(() => res.write(": ping\n\n"), HEARTBEAT_MS);
    beat.unref();
    res.on("close", () => {
      clearInterval(beat);
      set.delete(res);
      if (set.size === 0) this.clients.delete(userId);
    });
    res.write(`event: ready\ndata: {}\n\n`);
  }

  connections(userId: string) { return this.clients.get(userId)?.size ?? 0; }
  closeAll() { for (const set of this.clients.values()) for (const r of set) r.end(); this.clients.clear(); }
}

export const sseHub = new MemorySseHub();
let hub: RealtimeHub = sseHub;
let rolePub: ((role: "ADMIN" | "PROVIDER" | "CUSTOMER", event: string, data: unknown) => void) | null = null;
export const setRealtimeHub = (h: RealtimeHub) => { hub = h; };
export const setRolePublisher = (fn: (role: "ADMIN" | "PROVIDER" | "CUSTOMER", event: string, data: unknown) => void) => { rolePub = fn; };
export const publish = (userId: string, event: RealtimeEvent, data: unknown) => {
  try { hub.publish(userId, event, data); } catch { /* realtime is best-effort: the database is the source of truth */ }
};
export const publishToRole = (role: "ADMIN" | "PROVIDER" | "CUSTOMER", event: RealtimeEvent, data: unknown) => {
  try { rolePub?.(role, event, data); } catch { /* best-effort */ }
};
