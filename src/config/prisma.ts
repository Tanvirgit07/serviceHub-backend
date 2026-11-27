import net from "node:net";
import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");
if (net.setDefaultAutoSelectFamily) {
  net.setDefaultAutoSelectFamily(false);
}

import ws from "ws";
import { neonConfig } from "@neondatabase/serverless";
import { PrismaNeon } from "@prisma/adapter-neon";
import { PrismaPg } from "@prisma/adapter-pg";
import { env } from "./env.js";
import { PrismaClient } from "../generated/prisma/client.js";

/**
 * Neon (serverless Postgres) needs its WebSocket driver; a plain local / Docker / self-hosted Postgres
 * (development, tests, CI) needs the standard `pg` driver. We pick the right adapter from the URL.
 */
const isNeon = (() => {
  try {
    return new URL(env.databaseUrl).hostname.endsWith(".neon.tech");
  } catch {
    return false;
  }
})();

const adapter = isNeon
  ? (() => {
      neonConfig.webSocketConstructor = ws;
      return new PrismaNeon({ connectionString: env.databaseUrl });
    })()
  : new PrismaPg({ connectionString: env.databaseUrl });

/**
 * Interactive transactions (payments, orders, ledger postings) make many round-trips. Prisma's 5 s default is
 * too tight on a remote database such as Neon, where every query adds latency — a slow-but-correct transaction
 * would be rolled back. These limits only cap how long a transaction may run; they do not change behaviour.
 */
export const prisma = new PrismaClient({ adapter, transactionOptions: { maxWait: 10_000, timeout: 30_000 } });
