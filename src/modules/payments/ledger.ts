import { randomUUID } from "node:crypto";
import type { Prisma } from "../../generated/prisma/client.js";
import type { LedgerAccount, LedgerDirection, LedgerKind } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { fromCents, toCents, type Cents } from "./money.js";

type Db = Prisma.TransactionClient | typeof prisma;

export interface LedgerLine { account: LedgerAccount; direction: LedgerDirection; cents: Cents; providerId?: string; description?: string }
export interface LedgerRefs { paymentId?: string; orderId?: string; refundId?: string; payoutId?: string }

export const debit = (account: LedgerAccount, cents: Cents, extra: Pick<LedgerLine, "providerId" | "description"> = {}): LedgerLine => ({ account, direction: "DEBIT", cents, ...extra });
export const credit = (account: LedgerAccount, cents: Cents, extra: Pick<LedgerLine, "providerId" | "description"> = {}): LedgerLine => ({ account, direction: "CREDIT", cents, ...extra });

/**
 * THE only way money is written to the books. Must be called inside the caller's DB transaction, so the entries commit
 * (or roll back) together with the business change they describe. Refuses an unbalanced set before it reaches the
 * database; the deferred constraint trigger in the migration re-checks the same rule at COMMIT.
 * Zero-value lines are dropped; returns null when nothing is left to post.
 */
export const postTransaction = async (tx: Db, o: { kind: LedgerKind; currency: string; lines: LedgerLine[] } & LedgerRefs): Promise<string | null> => {
  const lines = o.lines.filter((l) => l.cents !== 0);
  if (lines.some((l) => !Number.isInteger(l.cents) || l.cents < 0)) throw new AppError("Ledger lines must be positive whole minor units", 500);
  const balance = lines.reduce((s, l) => s + (l.direction === "DEBIT" ? l.cents : -l.cents), 0);
  if (balance !== 0) throw new AppError(`Refusing to post an unbalanced ledger transaction (off by ${balance} minor units)`, 500);
  if (lines.length === 0) return null;
  const transactionId = randomUUID();
  await tx.ledgerEntry.createMany({
    data: lines.map((l) => ({
      transactionId, kind: o.kind, account: l.account, direction: l.direction, amount: fromCents(l.cents), currency: o.currency,
      description: l.description ?? "", paymentId: o.paymentId, orderId: o.orderId, refundId: o.refundId, payoutId: o.payoutId, providerId: l.providerId,
    })),
  });
  return transactionId;
};

/** Per-provider balances in one query. */
export const providerBalances = async (db: Db, providerId: string) => {
  const rows = await db.ledgerEntry.groupBy({ by: ["account", "direction"], where: { providerId, account: { in: ["PROVIDER_PENDING", "PROVIDER_PAYABLE"] } }, _sum: { amount: true } });
  const net = (account: LedgerAccount) => rows.filter((r) => r.account === account).reduce((s, r) => s + (r.direction === "CREDIT" ? 1 : -1) * toCents(r._sum.amount ?? 0), 0);
  return { pending: net("PROVIDER_PENDING"), payable: net("PROVIDER_PAYABLE") };
};

/** Serialises everything that touches one provider's balance for the rest of the transaction. */
export const lockProviderBalance = (tx: Prisma.TransactionClient, providerId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`provider-balance:${providerId}`}, 0))`;

/** Proof that the books balance: global debits == credits, no unbalanced transaction, plus every account's position. */
export const integrityReport = async () => {
  const [byAccount, unbalanced, totals] = await Promise.all([
    prisma.ledgerEntry.groupBy({ by: ["account", "direction"], _sum: { amount: true }, _count: { _all: true } }),
    prisma.$queryRaw<{ transactionId: string; difference: Prisma.Decimal }[]>`
      SELECT "transactionId", SUM(CASE WHEN "direction" = 'DEBIT' THEN "amount" ELSE -"amount" END) AS "difference"
      FROM "LedgerEntry" GROUP BY "transactionId" HAVING SUM(CASE WHEN "direction" = 'DEBIT' THEN "amount" ELSE -"amount" END) <> 0 LIMIT 50`,
    prisma.ledgerEntry.groupBy({ by: ["direction"], _sum: { amount: true }, _count: { _all: true } }),
  ]);
  const sum = (d: LedgerDirection) => toCents(totals.find((t) => t.direction === d)?._sum.amount ?? 0);
  const totalDebits = sum("DEBIT"); const totalCredits = sum("CREDIT");
  const accounts = [...new Set(byAccount.map((r) => r.account))].map((account) => {
    const d = toCents(byAccount.find((r) => r.account === account && r.direction === "DEBIT")?._sum.amount ?? 0);
    const c = toCents(byAccount.find((r) => r.account === account && r.direction === "CREDIT")?._sum.amount ?? 0);
    return { account, debits: d / 100, credits: c / 100, balance: (c - d) / 100 };
  });
  return {
    balanced: totalDebits === totalCredits && unbalanced.length === 0,
    totalDebits: totalDebits / 100, totalCredits: totalCredits / 100, difference: (totalDebits - totalCredits) / 100,
    entries: totals.reduce((s, t) => s + t._count._all, 0),
    unbalancedTransactions: unbalanced.map((u) => ({ transactionId: u.transactionId, difference: Number(u.difference) })),
    accounts,
  };
};
