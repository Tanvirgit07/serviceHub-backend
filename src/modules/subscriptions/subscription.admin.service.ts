import type { BillingInterval, Prisma, SubscriptionStatus } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { sanitizeHtml, stripHtml } from "../../utils/sanitizeHtml.js";
import { getSetting } from "../platform/platform.service.js";
import { addPeriod, getDefaultPlan, isLive, monthlyEquivalent, toPlanDto } from "./plan.shared.js";
import { applyPaidInvoice, toInvoiceDto } from "./subscription.service.js";
import { notifySubscription } from "./subscription.notify.js";

const num = (v: unknown) => Number(v);
const slug = (name: string) => name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
const isUnique = (e: unknown) => (e as { code?: string }).code === "P2002";

/* --------------------------------------------------- plans --------------------------------------------------- */
export interface PlanInput {
  name: string; description?: string; monthlyPrice: number; yearlyPrice: number; commissionDiscount: number; maxServices: number; maxStaff: number; features: string[];
  trialDays: number; isActive: boolean; isPopular: boolean; isDefault?: boolean; sortOrder?: number;
}

const listPlans = async () => {
  const [plans, groups] = await Promise.all([
    prisma.plan.findMany({ orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] }),
    prisma.subscription.groupBy({ by: ["planId"], where: { status: { in: ["ACTIVE", "TRIALING"] } }, _count: { _all: true } }),
  ]);
  const counts = new Map(groups.map((g) => [g.planId, g._count._all]));
  return plans.map((p) => ({ ...toPlanDto(p), subscribers: counts.get(p.id) ?? 0 }));
};

const cleanFeatures = (f: string[]) => f.map((x) => stripHtml(x).trim().slice(0, 120)).filter(Boolean).slice(0, 20);

const createPlan = async (input: PlanInput) => {
  const key = slug(input.name);
  if (!key) throw new AppError("Give the plan a name", 400);
  try {
    const created = await prisma.$transaction(async (tx) => {
      if (input.isDefault) await tx.plan.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
      return tx.plan.create({
        data: {
          key, name: input.name.trim(), description: sanitizeHtml(input.description ?? ""), monthlyPrice: input.monthlyPrice, yearlyPrice: input.yearlyPrice, commissionDiscount: input.commissionDiscount,
          maxServices: input.maxServices, maxStaff: input.maxStaff, features: cleanFeatures(input.features), trialDays: input.trialDays, isActive: input.isActive, isPopular: input.isPopular,
          isDefault: input.isDefault ?? false, sortOrder: input.sortOrder ?? (await tx.plan.count()) + 1,
        },
      });
    });
    return toPlanDto(created);
  } catch (e) { if (isUnique(e)) throw new AppError("A plan with this name already exists", 409); throw e; }
};

const updatePlan = async (id: string, input: Partial<PlanInput>) => {
  const before = await prisma.plan.findUnique({ where: { id } });
  if (!before) throw new AppError("Plan not found", 404);
  const next = { ...toPlanDto(before), ...input } as ReturnType<typeof toPlanDto>;
  if (before.isDefault && input.isActive === false) throw new AppError("The default (free) plan can't be switched off — make another plan the default first", 409);
  if (input.isDefault === false && before.isDefault) throw new AppError("There must always be a default plan. Make another plan the default instead", 409);
  if ((input.isDefault ?? before.isDefault) && (next.monthlyPrice > 0 || next.yearlyPrice > 0)) throw new AppError("The default plan has to be free (price 0)", 400);
  try {
    const row = await prisma.$transaction(async (tx) => {
      if (input.isDefault && !before.isDefault) await tx.plan.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
      return tx.plan.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name.trim(), key: slug(input.name) || before.key } : {}),
          ...(input.description !== undefined ? { description: sanitizeHtml(input.description) } : {}),
          ...(input.monthlyPrice !== undefined ? { monthlyPrice: input.monthlyPrice } : {}), ...(input.yearlyPrice !== undefined ? { yearlyPrice: input.yearlyPrice } : {}),
          ...(input.commissionDiscount !== undefined ? { commissionDiscount: input.commissionDiscount } : {}), ...(input.maxServices !== undefined ? { maxServices: input.maxServices } : {}),
          ...(input.maxStaff !== undefined ? { maxStaff: input.maxStaff } : {}), ...(input.features !== undefined ? { features: cleanFeatures(input.features) } : {}),
          ...(input.trialDays !== undefined ? { trialDays: input.trialDays } : {}), ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          ...(input.isPopular !== undefined ? { isPopular: input.isPopular } : {}), ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}), ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        },
      });
    });
    return { before: toPlanDto(before), after: toPlanDto(row) };
  } catch (e) { if (isUnique(e)) throw new AppError("A plan with this name already exists", 409); throw e; }
};

const publicPlans = async () => (await prisma.plan.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] })).map(toPlanDto);

/* ---------------------------------------------- subscriptions ---------------------------------------------- */
const include = { plan: true, pendingPlan: true, provider: { select: { id: true, name: true, email: true, businessProfile: { select: { businessName: true } } } } } satisfies Prisma.SubscriptionInclude;
type Row = Prisma.SubscriptionGetPayload<{ include: typeof include }>;
const toSubDto = (s: Row, now = new Date()) => ({
  id: s.id, number: s.number, status: s.status, live: isLive(s, now), interval: s.interval, startedAt: s.startedAt, currentPeriodStart: s.currentPeriodStart, currentPeriodEnd: s.currentPeriodEnd,
  trialEndsAt: s.trialEndsAt, cancelAtPeriodEnd: s.cancelAtPeriodEnd, cancelledAt: s.cancelledAt, cancelReason: s.cancelReason,
  plan: { id: s.plan.id, name: s.plan.name, key: s.plan.key }, pendingPlan: s.pendingPlan ? { id: s.pendingPlan.id, name: s.pendingPlan.name } : null,
  provider: { id: s.provider.id, name: s.provider.businessProfile?.businessName ?? s.provider.name, email: s.provider.email },
  mrr: s.status === "ACTIVE" ? Math.round(monthlyEquivalent(s.plan, s.interval) * 100) / 100 : 0,
});

export interface SubscriptionQuery { page?: string; limit?: string; status?: SubscriptionStatus; planId?: string; search?: string; sort: "newest" | "oldest" | "renews" | "mrr" }

const list = async (q: SubscriptionQuery) => {
  const pagination = getPagination(q);
  const now = new Date();
  const filters: Prisma.SubscriptionWhereInput[] = [];
  if (q.status) filters.push({ status: q.status });
  if (q.planId) filters.push({ planId: q.planId });
  if (q.search) {
    const c = { contains: q.search, mode: "insensitive" as const };
    filters.push({ OR: [{ number: c }, { provider: { name: c } }, { provider: { email: c } }, { provider: { businessProfile: { businessName: c } } }] });
  }
  const where: Prisma.SubscriptionWhereInput = { AND: filters };
  const orderBy: Prisma.SubscriptionOrderByWithRelationInput[] = q.sort === "oldest" ? [{ startedAt: "asc" }] : q.sort === "renews" ? [{ currentPeriodEnd: "asc" }] : [{ startedAt: "desc" }];
  const [rows, total, stats] = await Promise.all([
    prisma.subscription.findMany({ where, include, orderBy: [...orderBy, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.subscription.count({ where }),
    overview(now),
  ]);
  return { items: rows.map((s) => toSubDto(s, now)), meta: { ...paginationMeta(pagination, total), ...stats } };
};

/** MRR, counts, churn and a 6-month revenue trend. */
const overview = async (now = new Date()) => {
  const since = new Date(now.getTime() - 30 * 86_400_000);
  const [active, groups, churnedRecent, totalProviders] = await Promise.all([
    prisma.subscription.findMany({ where: { status: "ACTIVE" }, include: { plan: true } }),
    prisma.subscription.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.subscription.count({ where: { status: { in: ["CANCELLED", "EXPIRED"] }, updatedAt: { gte: since } } }),
    prisma.account.count({ where: { role: "PROVIDER", deletedAt: null } }),
  ]);
  const counts = { ACTIVE: 0, TRIALING: 0, EXPIRED: 0, CANCELLED: 0 } as Record<string, number>;
  for (const g of groups) counts[g.status] = g._count._all;
  const mrr = active.reduce((t, s) => t + monthlyEquivalent(s.plan, s.interval), 0);
  const trendRows = await prisma.$queryRaw<{ month: string; revenue: string; invoices: bigint }[]>`
    SELECT to_char(date_trunc('month', "paidAt"), 'YYYY-MM') AS month, SUM("amount")::text AS revenue, COUNT(*) AS invoices
    FROM "SubscriptionInvoice" WHERE "status" = 'PAID' AND "paidAt" >= ${new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1))} GROUP BY 1 ORDER BY 1`;
  const byMonth = new Map(trendRows.map((r) => [r.month, { revenue: Number(r.revenue), invoices: Number(r.invoices) }]));
  const trend = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5 + i, 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    return { month: key, label: d.toLocaleString("en", { month: "short", timeZone: "UTC" }), revenue: byMonth.get(key)?.revenue ?? 0, invoices: byMonth.get(key)?.invoices ?? 0 };
  });
  const base = counts.ACTIVE + counts.TRIALING + churnedRecent;
  return {
    counts, totalProviders, stats: { mrr: Math.round(mrr * 100) / 100, active: counts.ACTIVE, trialing: counts.TRIALING, churnRate: base ? Math.round((churnedRecent / base) * 1000) / 10 : 0, churned30d: churnedRecent }, trend,
  };
};

const loadRow = async (id: string) => {
  const s = await prisma.subscription.findFirst({ where: { OR: [{ id }, { number: id }] }, include });
  if (!s) throw new AppError("Subscription not found", 404);
  return s;
};
const reason = (v: string) => { const r = stripHtml(v).trim(); if (r.length < 3) throw new AppError("Give a short reason (at least 3 characters)", 400); return r.slice(0, 300); };

/** Admin override: move a provider to another plan right now, no charge (a goodwill / correction tool, always with a reason). */
const changePlan = async (ref: string, input: { planId: string; interval?: BillingInterval; reason: string }) => {
  const sub = await loadRow(ref);
  const why = reason(input.reason);
  const plan = await prisma.plan.findUnique({ where: { id: input.planId } });
  if (!plan) throw new AppError("Plan not found", 404);
  if (plan.isDefault) throw new AppError("To put a provider on the free plan, cancel their subscription", 400);
  const interval = input.interval ?? sub.interval;
  const now = new Date();
  const keepsPeriod = sub.status === "ACTIVE" && isLive(sub, now);
  await prisma.subscription.update({
    where: { id: sub.id },
    data: { planId: plan.id, interval, status: "ACTIVE", cancelAtPeriodEnd: false, cancelledAt: null, cancelReason: null, pendingPlanId: null, pendingInterval: null, trialEndsAt: null, currentPeriodStart: keepsPeriod ? sub.currentPeriodStart : now, currentPeriodEnd: keepsPeriod ? sub.currentPeriodEnd : addPeriod(now, interval) },
  });
  await notifySubscription(sub.providerId, "changed", `Your plan was changed to ${plan.name}`, `ServiceHub support moved you to the ${plan.name} plan. ${why}`);
  return { number: sub.number, before: { plan: sub.plan.name, status: sub.status, interval: sub.interval }, after: { plan: plan.name, interval, reason: why }, subscription: toSubDto(await loadRow(sub.id)) };
};

const cancelByAdmin = async (ref: string, input: { reason: string; immediately?: boolean }) => {
  const sub = await loadRow(ref);
  if (!["ACTIVE", "TRIALING"].includes(sub.status)) throw new AppError(`A subscription that is ${sub.status.toLowerCase()} can't be cancelled`, 409);
  const why = reason(input.reason);
  const now = new Date();
  await prisma.subscription.update({
    where: { id: sub.id },
    data: input.immediately || sub.status === "TRIALING" ? { status: "CANCELLED", cancelledAt: now, currentPeriodEnd: now, cancelReason: why, pendingPlanId: null, pendingInterval: null } : { cancelAtPeriodEnd: true, cancelReason: why, pendingPlanId: null, pendingInterval: null },
  });
  await notifySubscription(sub.providerId, "cancelled", input.immediately ? "Your subscription was cancelled" : "Your subscription will end", `ServiceHub support ${input.immediately ? "cancelled" : "scheduled the end of"} your ${sub.plan.name} plan. ${why}`);
  return { number: sub.number, before: { status: sub.status, cancelAtPeriodEnd: sub.cancelAtPeriodEnd }, after: { status: input.immediately || sub.status === "TRIALING" ? "CANCELLED" : sub.status, cancelAtPeriodEnd: !input.immediately && sub.status !== "TRIALING", reason: why }, subscription: toSubDto(await loadRow(sub.id)) };
};

/** Bring an expired / cancelled subscription back for a full new period without a charge (comp). */
const reactivate = async (ref: string, input: { reason: string }) => {
  const sub = await loadRow(ref);
  if (!["EXPIRED", "CANCELLED"].includes(sub.status)) throw new AppError("Only expired or cancelled subscriptions can be reactivated", 409);
  const why = reason(input.reason);
  const now = new Date();
  await prisma.subscription.update({ where: { id: sub.id }, data: { status: "ACTIVE", currentPeriodStart: now, currentPeriodEnd: addPeriod(now, sub.interval), cancelAtPeriodEnd: false, cancelledAt: null, cancelReason: null, pendingPlanId: null, pendingInterval: null, trialEndsAt: null } });
  await notifySubscription(sub.providerId, "reactivated", `Your ${sub.plan.name} plan is active again`, `ServiceHub support reactivated your plan. ${why}`);
  return { number: sub.number, before: { status: sub.status }, after: { status: "ACTIVE", reason: why }, subscription: toSubDto(await loadRow(sub.id)) };
};

/* ---------------------------------------------- invoices ---------------------------------------------- */
export interface InvoiceQuery { page?: string; limit?: string; status?: "PAID" | "PENDING" | "FAILED" | "VOID"; search?: string }
const invoiceInclude = { subscription: { select: { number: true } } } satisfies Prisma.SubscriptionInvoiceInclude;

const listInvoices = async (q: InvoiceQuery) => {
  const pagination = getPagination(q);
  const filters: Prisma.SubscriptionInvoiceWhereInput[] = [];
  if (q.status) filters.push({ status: q.status });
  if (q.search) { const c = { contains: q.search, mode: "insensitive" as const }; filters.push({ OR: [{ number: c }, { planName: c }, { reference: c }] }); }
  const where: Prisma.SubscriptionInvoiceWhereInput = { AND: filters };
  const [rows, total, pending] = await Promise.all([
    prisma.subscriptionInvoice.findMany({ where, include: invoiceInclude, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.subscriptionInvoice.count({ where }),
    prisma.subscriptionInvoice.count({ where: { status: "PENDING" } }),
  ]);
  const names = await prisma.account.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.providerId))] } }, select: { id: true, name: true, businessProfile: { select: { businessName: true } } } });
  const nameOf = new Map(names.map((n) => [n.id, n.businessProfile?.businessName ?? n.name]));
  return { items: rows.map((r) => ({ ...toInvoiceDto(r), provider: { id: r.providerId, name: nameOf.get(r.providerId) ?? "—" }, subscription: r.subscription.number })), meta: { ...paginationMeta(pagination, total), pending } };
};

/** An admin confirms that the money arrived. A stale invoice (its period already over) starts a fresh period from today. */
const markPaid = async (id: string, input: { reference: string }) => {
  const inv = await prisma.subscriptionInvoice.findUnique({ where: { id } });
  if (!inv) throw new AppError("Invoice not found", 404);
  const reference = stripHtml(input.reference).trim().slice(0, 80);
  if (reference.length < 3) throw new AppError("Enter the payment reference (at least 3 characters)", 400);
  const now = new Date();
  const periodStart = inv.periodEnd.getTime() <= now.getTime() ? now : inv.periodStart;
  const periodEnd = inv.periodEnd.getTime() <= now.getTime() ? addPeriod(now, inv.interval) : inv.periodEnd;
  const paid = await prisma.$transaction(async (tx) => {
    const r = await tx.subscriptionInvoice.updateMany({ where: { id, status: "PENDING" }, data: { status: "PAID", paidAt: now, reference, periodStart, periodEnd } });
    if (r.count !== 1) throw new AppError(`This invoice is ${inv.status.toLowerCase()} and can't be marked as paid`, 409);
    const fresh = await tx.subscriptionInvoice.findUniqueOrThrow({ where: { id } });
    await applyPaidInvoice(tx, fresh);
    return fresh;
  });
  await notifySubscription(inv.providerId, "paid", `Payment received — ${inv.planName} plan active`, `We confirmed invoice ${inv.number} (${num(inv.amount).toFixed(2)} ${inv.currency}). Your plan is active until ${paid.periodEnd.toDateString()}.`);
  return { number: inv.number, before: { status: inv.status }, after: { status: "PAID", reference }, invoice: toInvoiceDto(paid) };
};

const voidInvoice = async (id: string, input: { reason: string }) => {
  const inv = await prisma.subscriptionInvoice.findUnique({ where: { id } });
  if (!inv) throw new AppError("Invoice not found", 404);
  const why = reason(input.reason);
  const r = await prisma.subscriptionInvoice.updateMany({ where: { id, status: "PENDING" }, data: { status: "VOID", note: why } });
  if (r.count !== 1) throw new AppError(`This invoice is ${inv.status.toLowerCase()} and can't be voided`, 409);
  return { number: inv.number, before: { status: "PENDING" }, after: { status: "VOID", reason: why }, invoice: toInvoiceDto(await prisma.subscriptionInvoice.findUniqueOrThrow({ where: { id } })) };
};

export const subscriptionAdminService = { listPlans, createPlan, updatePlan, publicPlans, list, overview, changePlan, cancelByAdmin, reactivate, listInvoices, markPaid, voidInvoice, getDefaultPlan };
