/**
 * npm run db:reset-data -- --yes
 * Wipes ALL business data (accounts, orders, services, categories, payments, reviews, chats, tickets, subscriptions, …) and keeps
 * only what the platform needs to run: schema, admin accounts, admin roles, plans and platform settings.
 * It talks to DATABASE_URL, so check which database that is before running it.
 */
import { prisma } from "../src/config/prisma.js";

if (!process.argv.includes("--yes")) { console.error("Refusing to run without --yes (this deletes data)."); process.exit(1); }
const KEEP = new Set(["_prisma_migrations", "AdminRole", "Plan", "PlatformSetting", "Account"]);

const tables = (await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename::text AS tablename FROM pg_tables WHERE schemaname = 'public'`).map((t) => t.tablename);
const wipe = tables.filter((t) => !KEEP.has(t));
const count = async (t: string) => Number((await prisma.$queryRawUnsafe<{ c: bigint }[]>(`SELECT COUNT(*) AS c FROM "${t}"`))[0]!.c);
const before: Record<string, number> = {};
for (const t of [...wipe, "Account"]) before[t] = await count(t);

await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${wipe.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`);
const removed = await prisma.$executeRawUnsafe(`DELETE FROM "Account" WHERE "role" <> 'ADMIN'`);
for (const seq of ["order_number_seq", "payment_number_seq", "receipt_number_seq", "refund_number_seq", "payout_number_seq", "ticket_number_seq", "dispute_number_seq", "subscription_number_seq", "subscription_invoice_seq"]) {
  const start: Record<string, number> = { order_number_seq: 10001, payment_number_seq: 70001, receipt_number_seq: 20001, refund_number_seq: 3001, payout_number_seq: 5001, ticket_number_seq: 4401, dispute_number_seq: 2201, subscription_number_seq: 901, subscription_invoice_seq: 30001 };
  await prisma.$executeRawUnsafe(`ALTER SEQUENCE "${seq}" RESTART WITH ${start[seq]}`);
}
console.info("Deleted rows per table:", Object.fromEntries(Object.entries(before).filter(([, n]) => n > 0)));
console.info(`Non-admin accounts removed: ${removed}`);
console.info("Kept:", { adminAccounts: await count("Account"), roles: await count("AdminRole"), plans: await count("Plan"), settings: await count("PlatformSetting") });
await prisma.$disconnect();
process.exit(0);
