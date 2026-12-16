import Stripe from "stripe";
import { Prisma } from "../../generated/prisma/client.js";
import type { LedgerKind } from "../../generated/prisma/enums.js";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { getSetting } from "../platform/platform.service.js";
import { scheduledRange } from "../orders/order.shared.js";
import { credit, debit, lockProviderBalance, postTransaction } from "./ledger.js";
import { num, toCents } from "./money.js";
import { availableToWithdraw } from "./payout.service.js";

/**
 * Provider dashboard numbers. Balances come from the ledger (what can really be withdrawn); lifetime / per-service /
 * monthly figures come from the payment snapshots (so cash jobs count too) net of refunds.
 *  available — withdrawable now (completed orders, after reserved payouts)   pending — paid online, order not COMPLETED yet
 *  reserved  — promised to payout requests still open                         owed — cash commission the provider owes (balance below zero)
 */
const earnings = async (providerId: string) => {
  const [{ currency, timezone }, cashRules, balance, lifetime, paidOut, byService, monthly] = await Promise.all([
    getSetting("general"),
    getSetting("cash"),
    availableToWithdraw(prisma, providerId),
    prisma.$queryRaw<{ orders: bigint; earned: Prisma.Decimal | null; commission: Prisma.Decimal | null; gross: Prisma.Decimal | null }[]>`
      SELECT COUNT(*) AS orders, SUM("providerEarning" * (1 - "refundedAmount" / "amount")) AS earned, SUM("commissionAmount" * (1 - "refundedAmount" / "amount")) AS commission, SUM("amount" - "refundedAmount") AS gross
      FROM "Payment" WHERE "providerId" = ${providerId} AND "status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')`,
    prisma.payout.aggregate({ where: { providerId, status: "PAID" }, _sum: { amount: true } }),
    prisma.$queryRaw<{ serviceId: string; title: string; orders: bigint; earned: Prisma.Decimal }[]>`
      SELECT s."id" AS "serviceId", s."title", COUNT(*) AS orders, SUM(p."providerEarning" * (1 - p."refundedAmount" / p."amount")) AS earned
      FROM "Payment" p JOIN "Order" o ON o."id" = p."orderId" JOIN "Service" s ON s."id" = o."serviceId"
      WHERE p."providerId" = ${providerId} AND p."status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')
      GROUP BY s."id", s."title" ORDER BY earned DESC LIMIT 20`,
    getSetting("general").then(({ timezone: tz }) => prisma.$queryRaw<{ month: string; orders: bigint; earned: Prisma.Decimal }[]>`
      SELECT to_char(p."paidAt" AT TIME ZONE ${tz}, 'YYYY-MM') AS month, COUNT(*) AS orders, SUM(p."providerEarning" * (1 - p."refundedAmount" / p."amount")) AS earned
      FROM "Payment" p
      WHERE p."providerId" = ${providerId} AND p."status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED') AND p."paidAt" >= now() - interval '12 months'
      GROUP BY 1 ORDER BY 1`),
  ]);
  const l = lifetime[0];
  const owed = Math.max(0, -balance.payable) / 100;
  return {
    currency, timezone,
    balance: { available: balance.available / 100, pending: balance.pending / 100, reserved: balance.reserved / 100, owed: Math.max(0, -balance.payable) / 100, ledger: balance.payable / 100 },
    /** cash jobs: what the provider owes from them and where new cash bookings stop (0 = no limit) */
    cash: { owed, limit: cashRules.maxProviderDue, paused: cashRules.maxProviderDue > 0 && owed >= cashRules.maxProviderDue },
    lifetime: { earned: num(l?.earned), commission: num(l?.commission), gross: num(l?.gross), orders: Number(l?.orders ?? 0), paidOut: num(paidOut._sum.amount) },
    byService: byService.map((s) => ({ serviceId: s.serviceId, title: s.title, orders: Number(s.orders), earned: Math.round(num(s.earned) * 100) / 100 })),
    monthly: monthly.map((m) => ({ month: m.month, orders: Number(m.orders), earned: Math.round(num(m.earned) * 100) / 100 })),
  };
};

/* ------------------------------------------------ transactions ------------------------------------------------ */
const TYPE: Record<LedgerKind, string> = { PAYMENT: "earning", EARNING_RELEASE: "release", CASH_SETTLEMENT: "cash_commission", REFUND: "refund", PAYOUT: "payout" };
export interface TransactionQuery { page?: string; limit?: string; kind?: LedgerKind[]; bucket?: "pending" | "available"; direction?: "CREDIT" | "DEBIT"; search?: string; from?: string; to?: string; sort: "newest" | "oldest" }

/**
 * The provider's movements on their two balances, straight from the ledger. `amount` is signed from the provider's point
 * of view (+ money owed to them, − money taken off). `bucket` says which balance moved: "pending" or "available".
 */
const transactions = async (providerId: string, q: TransactionQuery) => {
  const pagination = getPagination(q);
  const { timezone } = await getSetting("general");
  const range = scheduledRange(timezone, q.from, q.to) as Prisma.DateTimeFilter | undefined;
  const account = q.bucket === "pending" ? "PROVIDER_PENDING" as const : q.bucket === "available" ? "PROVIDER_PAYABLE" as const : undefined;
  let orderIds: string[] | undefined;
  if (q.search) orderIds = (await prisma.order.findMany({ where: { providerId, OR: [{ number: { contains: q.search, mode: "insensitive" } }, { service: { title: { contains: q.search, mode: "insensitive" } } }] }, select: { id: true }, take: 500 })).map((o) => o.id);
  const where: Prisma.LedgerEntryWhereInput = {
    providerId, account: account ?? { in: ["PROVIDER_PENDING", "PROVIDER_PAYABLE"] },
    ...(q.kind?.length ? { kind: { in: q.kind } } : {}), ...(q.direction ? { direction: q.direction } : {}), ...(range ? { createdAt: range } : {}),
    ...(orderIds ? { orderId: { in: orderIds } } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.ledgerEntry.findMany({ where, orderBy: [{ createdAt: q.sort === "oldest" ? "asc" : "desc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.ledgerEntry.count({ where }),
  ]);
  const ids = [...new Set(rows.map((r) => r.orderId).filter((i): i is string => !!i))];
  const orders = ids.length ? await prisma.order.findMany({ where: { id: { in: ids } }, select: { id: true, number: true, service: { select: { title: true } } } }) : [];
  const byId = new Map(orders.map((o) => [o.id, o]));
  const payouts = rows.some((r) => r.payoutId) ? await prisma.payout.findMany({ where: { id: { in: rows.map((r) => r.payoutId).filter((i): i is string => !!i) } }, select: { id: true, number: true } }) : [];
  const payoutNo = new Map(payouts.map((p) => [p.id, p.number]));
  return {
    items: rows.map((r) => ({
      id: r.id, transactionId: r.transactionId, type: TYPE[r.kind], kind: r.kind, bucket: r.account === "PROVIDER_PENDING" ? "pending" : "available",
      direction: r.direction, amount: (r.direction === "CREDIT" ? 1 : -1) * num(r.amount), currency: r.currency, description: r.description,
      order: r.orderId && byId.get(r.orderId) ? { id: r.orderId, number: byId.get(r.orderId)!.number, service: byId.get(r.orderId)!.service.title } : null,
      payoutNumber: r.payoutId ? payoutNo.get(r.payoutId) ?? null : null, createdAt: r.createdAt,
    })),
    meta: paginationMeta(pagination, total),
  };
};

const payDue = async (providerId: string, input: { amount?: number; gateway?: "stripe" | "sandbox" }) => {
  const [{ currency }, balance, provider] = await Promise.all([
    getSetting("general"),
    availableToWithdraw(prisma, providerId),
    prisma.account.findUniqueOrThrow({ where: { id: providerId }, select: { email: true } }),
  ]);
  const owedC = Math.max(0, -balance.payable);
  if (owedC <= 0) throw new AppError("You have no cash commission due to pay.", 409);

  const requestedC = input.amount !== undefined ? toCents(input.amount) : owedC;
  const payC = Math.min(requestedC, owedC);
  if (payC <= 0) throw new AppError("Amount must be greater than zero.", 400);

  const useSandbox = input.gateway === "sandbox" || (!env.payments.stripe.secretKey && env.nodeEnv !== "production");
  if (useSandbox) {
    if (env.nodeEnv === "production" && input.gateway === "sandbox") throw new AppError("Sandbox mode is not available in production.", 400);
    const settled = await prisma.$transaction(async (tx) => {
      await lockProviderBalance(tx, providerId);
      const fresh = await availableToWithdraw(tx, providerId);
      const freshOwedC = Math.max(0, -fresh.payable);
      const finalC = Math.min(payC, freshOwedC);
      if (finalC <= 0) throw new AppError("Your due balance is already settled.", 409);
      await postTransaction(tx, {
        kind: "CASH_SETTLEMENT",
        currency,
        lines: [
          debit("GATEWAY_CLEARING", finalC, { description: "Provider cash due settled via Sandbox" }),
          credit("PROVIDER_PAYABLE", finalC, { providerId, description: "Cash commission due paid (Sandbox)" }),
        ],
      });
      return finalC;
    });
    return { mode: "settled" as const, amount: settled / 100, currency, url: null };
  }

  if (!env.payments.stripe.secretKey) throw new AppError("Online payment gateway is not configured to settle dues.", 503);
  const stripe = new Stripe(env.payments.stripe.secretKey, { maxNetworkRetries: 2, timeout: 20_000 });
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    customer_email: provider.email,
    line_items: [{
      quantity: 1,
      price_data: {
        currency: currency.toLowerCase(),
        unit_amount: payC,
        product_data: { name: "Cash Commission Due Settlement", description: "ServiceHub platform cash commission settlement" },
      },
    }],
    metadata: { type: "provider_due", providerId, amountCents: String(payC), currency },
    success_url: `${env.appUrl}/provider/p_earnings?due_session={CHECKOUT_SESSION_ID}`,
    cancel_url: `${env.appUrl}/provider/p_earnings`,
  });
  if (!session.url) throw new AppError("Stripe returned no checkout URL.", 502);
  return { mode: "redirect" as const, amount: payC / 100, currency, url: session.url };
};

const confirmPayDue = async (providerId: string, sessionId: string) => {
  if (!env.payments.stripe.secretKey) throw new AppError("Stripe is not configured.", 503);
  const stripe = new Stripe(env.payments.stripe.secretKey, { maxNetworkRetries: 2, timeout: 20_000 });
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.metadata?.type !== "provider_due" || session.metadata?.providerId !== providerId) {
    throw new AppError("Invalid settlement session for this provider.", 403);
  }
  if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
    throw new AppError("Payment has not been completed yet.", 409);
  }
  const paidC = session.amount_total ?? Number(session.metadata?.amountCents ?? 0);
  if (paidC <= 0) throw new AppError("Invalid paid amount.", 400);
  const currency = (session.currency ?? session.metadata?.currency ?? "USD").toUpperCase();

  return prisma.$transaction(async (tx) => {
    await lockProviderBalance(tx, providerId);
    const existing = await tx.ledgerEntry.findFirst({
      where: { providerId, kind: "CASH_SETTLEMENT", direction: "CREDIT", description: { contains: sessionId } },
      select: { id: true },
    });
    if (existing) return { alreadySettled: true, amount: paidC / 100, currency };
    await postTransaction(tx, {
      kind: "CASH_SETTLEMENT",
      currency,
      lines: [
        debit("GATEWAY_CLEARING", paidC, { description: `Provider cash due settled via Stripe (${sessionId})` }),
        credit("PROVIDER_PAYABLE", paidC, { providerId, description: `Cash commission due paid via Stripe (${sessionId})` }),
      ],
    });
    return { alreadySettled: false, amount: paidC / 100, currency };
  });
};

export const earningsService = { earnings, transactions, payDue, confirmPayDue };
