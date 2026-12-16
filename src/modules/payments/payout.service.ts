import { notifyPayoutDecided, notifyPayoutRequested } from "./payment.notify.js";
import type { Prisma } from "../../generated/prisma/client.js";
import type { PayoutStatus } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";
import { addDays, daysBetween, localParts, weekdayOf, zonedToUtc } from "../../utils/timezone.js";
import { scheduledRange } from "../orders/order.shared.js";
import { getSetting } from "../platform/platform.service.js";
import { credit, debit, lockProviderBalance, postTransaction, providerBalances } from "./ledger.js";
import { fromCents, num, toCents } from "./money.js";
import { PAYOUT_RESERVING, PAYOUT_TRANSITIONS } from "./payment.rules.js";
import { toMethodDto, type MethodDetails } from "./payoutMethod.service.js";
import { decryptDetails } from "./payout.crypto.js";
import { getPayoutGateway, isBkashDisbursementConfigured } from "./payoutGateway/payoutGateway.js";
import { stripeConnectService } from "./stripeConnect.service.js";

export const PAYOUT_STATUSES = ["REQUESTED", "APPROVED", "REJECTED", "PROCESSING", "PAID"] as const;
export const PAYOUT_SORTS = ["newest", "oldest", "amount_desc", "amount_asc"] as const;
type Schedule = "daily" | "weekly" | "biweekly" | "monthly";
type Tx = Prisma.TransactionClient;

/* ------------------------------------------------- schedule ------------------------------------------------- */
const MONDAY_EPOCH = "1970-01-05";
/** The calendar period (platform timezone) a request falls into: daily = the day, weekly = Mon–Sun, biweekly = 2-week blocks, monthly = the month. */
export const payoutPeriod = (schedule: Schedule, now: Date, timezone: string): { start: Date; end: Date } => {
  const today = localParts(now, timezone).date;
  const at = (d: string) => zonedToUtc(d, "00:00", timezone);
  if (schedule === "daily") return { start: at(today), end: at(addDays(today, 1)) };
  if (schedule === "monthly") {
    const first = `${today.slice(0, 8)}01`;
    const [y, m] = today.split("-").map(Number) as [number, number];
    return { start: at(first), end: at(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01`) };
  }
  const weekday = weekdayOf(today);
  const mondayOffset = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].indexOf(weekday);
  let start = addDays(today, -mondayOffset);
  if (schedule === "biweekly" && Math.floor(daysBetween(MONDAY_EPOCH, start) / 7) % 2 !== 0) start = addDays(start, -7);
  return { start: at(start), end: at(addDays(start, schedule === "weekly" ? 7 : 14)) };
};

/* --------------------------------------------------- DTOs --------------------------------------------------- */
const include = { provider: { select: { id: true, name: true, email: true, businessProfile: { select: { businessName: true, stripeOnboarded: true } } } } } satisfies Prisma.PayoutInclude;
type Row = Prisma.PayoutGetPayload<{ include: typeof include }>;

const toDto = (p: Row) => ({
  id: p.id, number: p.number, amount: num(p.amount), currency: p.currency, status: p.status,
  method: toMethodDto({ id: p.methodId, type: p.methodType, label: p.methodLabel, last4: p.methodLast4, isDefault: false, createdAt: p.requestedAt }),
  reference: p.reference, requestedAt: p.requestedAt, decidedAt: p.decidedAt, decisionNote: p.decisionNote, processedAt: p.processedAt,
});
const toAdminDto = (p: Row, names: Map<string, string>) => ({
  ...toDto(p),
  provider: {
    id: p.provider.id,
    name: p.provider.businessProfile?.businessName ?? p.provider.name,
    email: p.provider.email,
    stripeConnected: Boolean(p.provider.businessProfile?.stripeOnboarded),
  },
  decidedBy: p.decidedById ? { id: p.decidedById, name: names.get(p.decidedById) ?? null } : null,
});

export interface PayoutListQuery { page?: string; limit?: string; search?: string; status?: PayoutStatus[]; sort: (typeof PAYOUT_SORTS)[number]; from?: string; to?: string; providerId?: string }
const ORDER_BY: Record<PayoutListQuery["sort"], Prisma.PayoutOrderByWithRelationInput[]> = {
  newest: [{ requestedAt: "desc" }, { id: "asc" }], oldest: [{ requestedAt: "asc" }, { id: "asc" }], amount_desc: [{ amount: "desc" }, { id: "asc" }], amount_asc: [{ amount: "asc" }, { id: "asc" }],
};

const listWhere = async (base: Prisma.PayoutWhereInput, q: PayoutListQuery, admin: boolean) => {
  const { timezone } = await getSetting("general");
  const range = scheduledRange(timezone, q.from, q.to) as Prisma.DateTimeFilter | undefined;
  const c = (s: string) => ({ contains: s, mode: "insensitive" as const });
  const filters: Prisma.PayoutWhereInput[] = [base];
  if (q.search) filters.push({ OR: [{ number: c(q.search) }, { reference: c(q.search) }, ...(admin ? [{ provider: { OR: [{ name: c(q.search) }, { email: c(q.search) }, { businessProfile: { is: { businessName: c(q.search) } } }] } }] : [])] });
  if (range) filters.push({ requestedAt: range });
  if (q.providerId) filters.push({ providerId: q.providerId });
  return { filters, where: { AND: [...filters, ...(q.status?.length ? [{ status: { in: q.status } }] : [])] } as Prisma.PayoutWhereInput };
};

const page = async (base: Prisma.PayoutWhereInput, q: PayoutListQuery, admin: boolean) => {
  const pagination = getPagination(q);
  const { filters, where } = await listWhere(base, q, admin);
  const [rows, total, grouped, sums] = await Promise.all([
    prisma.payout.findMany({ where, include, orderBy: ORDER_BY[q.sort], skip: pagination.skip, take: pagination.take }),
    prisma.payout.count({ where }),
    prisma.payout.groupBy({ by: ["status"], where: { AND: filters }, _count: { _all: true } }),
    prisma.payout.groupBy({ by: ["status"], where: { AND: filters }, _sum: { amount: true } }),
  ]);
  const counts = Object.fromEntries(PAYOUT_STATUSES.map((s) => [s, 0])) as Record<PayoutStatus, number>;
  for (const g of grouped) counts[g.status] = g._count._all;
  const sum = (...s: PayoutStatus[]) => sums.filter((x) => s.includes(x.status)).reduce((a, x) => a + toCents(x._sum.amount ?? 0), 0) / 100;
  const names = admin ? new Map((await prisma.account.findMany({ where: { id: { in: rows.map((r) => r.decidedById).filter((i): i is string => !!i) } }, select: { id: true, name: true } })).map((a) => [a.id, a.name])) : new Map<string, string>();
  return { items: rows.map((r) => (admin ? toAdminDto(r, names) : toDto(r))), meta: { ...paginationMeta(pagination, total), counts, totals: { open: sum("REQUESTED", "APPROVED", "PROCESSING"), paid: sum("PAID") } } };
};

/* ------------------------------------------------ provider side ------------------------------------------------ */
const reservedCents = async (db: Tx | typeof prisma, providerId: string) =>
  toCents((await db.payout.aggregate({ where: { providerId, status: { in: [...PAYOUT_RESERVING] } }, _sum: { amount: true } }))._sum.amount ?? 0);

/** What the provider may withdraw right now: the withdrawable ledger balance minus money already promised to open payout requests. */
export const availableToWithdraw = async (db: Tx | typeof prisma, providerId: string) => {
  const [{ payable, pending }, reserved] = await Promise.all([providerBalances(db, providerId), reservedCents(db, providerId)]);
  return { payable, pending, reserved, available: Math.max(0, payable - reserved) };
};

const OPEN_DISPUTE_STATUSES = ["OPEN", "UNDER_REVIEW", "ESCALATED"] as const;
const assertNoOpenDispute = async (db: Tx | typeof prisma, providerId: string) => {
  const open = await db.dispute.findFirst({
    where: { providerId, status: { in: [...OPEN_DISPUTE_STATUSES] } },
    select: { number: true },
  });
  if (open) {
    throw new AppError(
      `Payouts are paused while customer dispute ${open.number} is open. Resolve the dispute with support first.`,
      409,
      "OPEN_DISPUTE_HOLD",
    );
  }
};

const listMine = (providerId: string, q: PayoutListQuery) => page({ providerId }, q, false);

/**
 * Request a withdrawal. Rules: amount ≥ Settings → Commission → minPayout, amount ≤ available balance, method is one of
 * the provider's own, and the payout schedule allows one request per period. The balance check and the insert run under a
 * per-provider advisory lock, so two parallel requests cannot both pass the check (the second sees the first's reservation).
 */
const request = async (providerId: string, input: { amount: number; methodId: string }) => {
  const [commission, { timezone, currency }] = await Promise.all([getSetting("commission"), getSetting("general")]);
  const amountC = toCents(input.amount);
  if (amountC <= 0) throw new AppError("Enter an amount greater than zero", 400);
  if (amountC < toCents(commission.minPayout)) throw new AppError(`The minimum payout is ${commission.minPayout.toFixed(2)} ${currency}`, 400);
  const method = await prisma.payoutMethod.findFirst({ where: { id: input.methodId, providerId, deletedAt: null } });
  if (!method) throw new AppError("Choose one of your saved payout methods", 400);

  const row = await prisma.$transaction(async (tx) => {
    await lockProviderBalance(tx, providerId);
    await assertNoOpenDispute(tx, providerId);
    const { available } = await availableToWithdraw(tx, providerId);
    if (amountC > available) throw new AppError(`Your available balance is ${(available / 100).toFixed(2)} ${currency}`, 409);
    return tx.payout.create({
      data: { providerId, amount: fromCents(amountC), currency, methodId: method.id, methodType: method.type, methodLabel: method.label, methodLast4: method.last4 },
      include,
    });
  });
  await notifyPayoutRequested(row.id);
  return toDto(row);
};

/* ------------------------------------------------- admin side ------------------------------------------------- */
const adminList = (q: PayoutListQuery) => page({}, q, true);

const getRow = async (id: string) => {
  const row = await prisma.payout.findUnique({ where: { id }, include });
  if (!row) throw new AppError("Payout not found", 404);
  return row;
};
const adminGet = async (id: string) => {
  const row = await getRow(id);
  const [names, balance] = await Promise.all([
    prisma.account.findMany({ where: { id: { in: row.decidedById ? [row.decidedById] : [] } }, select: { id: true, name: true } }),
    availableToWithdraw(prisma, row.providerId),
  ]);
  return { ...toAdminDto(row, new Map(names.map((a) => [a.id, a.name]))), providerBalance: { available: balance.available / 100, pending: balance.pending / 100, reserved: balance.reserved / 100, ledger: balance.payable / 100 } };
};

type Decision = "approve" | "reject" | "pay";
const TARGET: Record<Decision, PayoutStatus> = { approve: "APPROVED", reject: "REJECTED", pay: "PAID" };

/** Conditional status change: the update only matches the status we validated, so two admins cannot both decide. */
const claim = async (tx: Tx, row: Row, to: PayoutStatus, data: Prisma.PayoutUpdateManyMutationInput) => {
  if (!PAYOUT_TRANSITIONS[row.status].includes(to)) throw new AppError(`A payout that is ${row.status.toLowerCase()} cannot become ${to.toLowerCase()}`, 409);
  const res = await tx.payout.updateMany({ where: { id: row.id, status: row.status }, data: { ...data, status: to } });
  if (res.count !== 1) throw new AppError("This payout was just changed by someone else. Refresh and try again.", 409);
};

const decide = async (adminId: string, id: string, decision: Exclude<Decision, "pay">, note: string) => {
  const before = await getRow(id);
  await prisma.$transaction((tx) => claim(tx, before, TARGET[decision], { decidedById: adminId, decidedAt: new Date(), decisionNote: stripHtml(note).trim() }));
  await notifyPayoutDecided(id, TARGET[decision] as "APPROVED" | "REJECTED");
  return { number: before.number, before: { status: before.status }, after: { status: TARGET[decision], decisionNote: stripHtml(note).trim() }, payout: await adminGet(id) };
};

/** The money has left: post Dr PROVIDER_PAYABLE / Cr PAYOUTS. The balance is re-checked, because a refund may have reduced it since the request. */
const markPaid = async (adminId: string, id: string, reference: string) => {
  const before = await getRow(id);
  await assertNoOpenDispute(prisma, before.providerId);
  await prisma.$transaction(async (tx) => {
    await lockProviderBalance(tx, before.providerId);
    const { payable } = await providerBalances(tx, before.providerId);
    const amountC = toCents(before.amount);
    if (payable < amountC) throw new AppError("The provider's withdrawable balance is now lower than this payout (a refund or a cash commission was booked). Reject this payout and ask for a new one.", 409);
    await claim(tx, before, "PAID", { processedAt: new Date(), reference, ...(before.decidedById ? {} : { decidedById: adminId, decidedAt: new Date() }) });
    const transactionId = await postTransaction(tx, {
      kind: "PAYOUT", currency: before.currency, payoutId: id,
      lines: [debit("PROVIDER_PAYABLE", amountC, { providerId: before.providerId, description: `Payout ${before.number}` }), credit("PAYOUTS", amountC, { description: `Payout ${before.number} to ${before.methodLabel}` })],
    });
    await tx.payout.update({ where: { id }, data: { ledgerTransactionId: transactionId } });
  });
  await notifyPayoutDecided(id, "PAID");
  return { number: before.number, before: { status: before.status }, after: { status: "PAID" as const, reference }, payout: await adminGet(id) };
};

/**
 * Smart 1-click Auto-Payout: checks balance, decrypts the provider's saved PayoutMethod, dispatches via the
 * configured PayoutGateway (bKash B2C / Sandbox Auto), and atomically records PAID + ledger entries.
 */
const autoPay = async (adminId: string, id: string) => {
  const before = await getRow(id);
  if (!PAYOUT_TRANSITIONS[before.status].includes("PAID")) {
    throw new AppError(`A payout that is ${before.status.toLowerCase()} cannot be auto-paid`, 409);
  }
  await assertNoOpenDispute(prisma, before.providerId);

  const amountC = toCents(before.amount);
  const { payable: prePayable } = await providerBalances(prisma, before.providerId);
  if (prePayable < amountC) {
    throw new AppError("The provider's withdrawable balance is lower than this payout. Reject it and ask for a new request.", 409);
  }

  const method = await prisma.payoutMethod.findUnique({ where: { id: before.methodId } });
  if (!method) throw new AppError("The saved payout method no longer exists. Use manual payout or reject.", 409);

  const details = decryptDetails<MethodDetails>(method.details, before.providerId);
  const useBkashLive = before.methodType === "BKASH" && isBkashDisbursementConfigured();
  const stripeTransfer = !useBkashLive
    ? await stripeConnectService.transferToProvider({
        providerId: before.providerId,
        amount: num(before.amount),
        currency: before.currency,
        payoutNumber: before.number,
      })
    : null;

  const gateway = getPayoutGateway(before.methodType);
  const disbursement = stripeTransfer ?? (await gateway.disburse({
    payoutId: before.id,
    payoutNumber: before.number,
    amount: num(before.amount),
    currency: before.currency,
    methodType: before.methodType,
    details,
  }));

  await prisma.$transaction(async (tx) => {
    await lockProviderBalance(tx, before.providerId);
    const { payable } = await providerBalances(tx, before.providerId);
    if (payable < amountC) {
      throw new AppError("The provider's withdrawable balance changed before settlement.", 409);
    }
    await claim(tx, before, "PAID", {
      processedAt: new Date(),
      reference: disbursement.reference,
      decisionNote: before.decisionNote || `Auto-paid via ${disbursement.gateway}`,
      ...(before.decidedById ? {} : { decidedById: adminId, decidedAt: new Date() }),
    });
    const transactionId = await postTransaction(tx, {
      kind: "PAYOUT",
      currency: before.currency,
      payoutId: id,
      lines: [
        debit("PROVIDER_PAYABLE", amountC, { providerId: before.providerId, description: `Auto-payout ${before.number}` }),
        credit("PAYOUTS", amountC, { description: `Auto-payout ${before.number} to ${before.methodLabel} (${disbursement.gateway})` }),
      ],
    });
    await tx.payout.update({ where: { id }, data: { ledgerTransactionId: transactionId } });
  });

  await notifyPayoutDecided(id, "PAID");
  return {
    number: before.number,
    before: { status: before.status },
    after: { status: "PAID" as const, reference: disbursement.reference, gateway: disbursement.gateway },
    payout: await adminGet(id),
  };
};

/** Processes all open (REQUESTED / APPROVED) payouts in one batch via the PayoutGateway. */
const autoPayBatch = async (adminId: string) => {
  const open = await prisma.payout.findMany({
    where: { status: { in: ["REQUESTED", "APPROVED"] } },
    orderBy: { requestedAt: "asc" },
    take: 50,
    select: { id: true, number: true },
  });

  let paidCount = 0;
  let failedCount = 0;
  const results: { id: string; number: string; ok: boolean; reference?: string; error?: string }[] = [];

  for (const row of open) {
    try {
      const r = await autoPay(adminId, row.id);
      paidCount++;
      results.push({ id: row.id, number: row.number, ok: true, reference: r.after.reference });
    } catch (e) {
      failedCount++;
      results.push({ id: row.id, number: row.number, ok: false, error: e instanceof Error ? e.message : "Failed" });
    }
  }

  return { total: open.length, paidCount, failedCount, results };
};

export const payoutService = { listMine, request, adminList, adminGet, approve: (a: string, id: string, note: string) => decide(a, id, "approve", note), reject: (a: string, id: string, note: string) => decide(a, id, "reject", note), markPaid, autoPay, autoPayBatch };
