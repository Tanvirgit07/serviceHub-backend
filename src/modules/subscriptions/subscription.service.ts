import type { BillingInterval, Plan, Prisma, Subscription, SubscriptionInvoice } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";
import { getSetting } from "../platform/platform.service.js";
import { getBilling } from "./billing.js";
import { addPeriod, cents, checkFits, DAY_MS, getDefaultPlan, getUsage, isLive, loadSubscription, monthlyEquivalent, priceOf, toPlanDto } from "./plan.shared.js";
import { notifyInvoicePending, notifySubscription } from "./subscription.notify.js";

type Tx = Prisma.TransactionClient;
const num = (v: unknown) => Number(v);

export const toInvoiceDto = (i: SubscriptionInvoice) => ({
  id: i.id, number: i.number, planName: i.planName, interval: i.interval, amount: num(i.amount), credit: num(i.credit), currency: i.currency, status: i.status,
  periodStart: i.periodStart, periodEnd: i.periodEnd, paidAt: i.paidAt, reference: i.reference, createdAt: i.createdAt,
});

/** Makes the paid invoice's plan / interval / period the subscription's current state. */
export const applyPaidInvoice = async (tx: Tx, inv: SubscriptionInvoice) => {
  await tx.subscription.update({
    where: { id: inv.subscriptionId },
    data: { planId: inv.planId, interval: inv.interval, status: "ACTIVE", currentPeriodStart: inv.periodStart, currentPeriodEnd: inv.periodEnd, trialEndsAt: null, cancelAtPeriodEnd: false, cancelledAt: null, cancelReason: null, pendingPlanId: null, pendingInterval: null },
  });
};

interface ChargeSpec { providerId: string; subscriptionId: string; plan: Plan; interval: BillingInterval; periodStart: Date; creditCents?: number; note?: string }

/**
 * Creates the invoice for one charge and collects it through the billing provider. A PAID invoice is applied at once; a PENDING one
 * (manual mode) waits for an admin to confirm the transfer. Returns the invoice as stored.
 */
const chargeAndRecord = async (spec: ChargeSpec): Promise<SubscriptionInvoice> => {
  const { currency } = await getSetting("general");
  const priceCents = cents(priceOf(spec.plan, spec.interval));
  const credit = Math.min(spec.creditCents ?? 0, priceCents);
  const amountCents = priceCents - credit;
  const periodEnd = addPeriod(spec.periodStart, spec.interval);
  const result = amountCents === 0
    ? { status: "PAID" as const, reference: credit > 0 ? "CREDIT" : "FREE" }
    : await getBilling().charge({ providerId: spec.providerId, amountCents, currency, description: `${spec.plan.name} plan (${spec.interval.toLowerCase()})` });

  const invoice = await prisma.$transaction(async (tx) => {
    const inv = await tx.subscriptionInvoice.create({
      data: {
        subscriptionId: spec.subscriptionId, providerId: spec.providerId, planId: spec.plan.id, planName: spec.plan.name, interval: spec.interval, amount: amountCents / 100, credit: credit / 100, currency,
        status: result.status, periodStart: spec.periodStart, periodEnd, paidAt: result.status === "PAID" ? new Date() : null, reference: result.reference, note: spec.note,
      },
    });
    if (result.status === "PAID") await applyPaidInvoice(tx, inv);
    return inv;
  });
  if (result.status === "PENDING") await notifyInvoicePending(spec.providerId, invoice.number, num(invoice.amount), currency, spec.plan.name);
  return invoice;
};

/* ------------------------------------------------- provider side ------------------------------------------------- */
const getMine = async (providerId: string) => {
  const now = new Date();
  const [sub, usage, defaultPlan, invoices, pending] = await Promise.all([
    loadSubscription(providerId), getUsage(providerId), getDefaultPlan(),
    prisma.subscriptionInvoice.findMany({ where: { providerId }, orderBy: { createdAt: "desc" }, take: 5 }),
    prisma.subscriptionInvoice.findFirst({ where: { providerId, status: "PENDING" }, orderBy: { createdAt: "desc" } }),
  ]);
  const live = sub && isLive(sub, now) ? sub : null;
  const plan = live ? live.plan : defaultPlan;
  return {
    plan: toPlanDto(plan), isFree: !live, billingMode: getBilling().name,
    subscription: sub && (live || pending) ? {
      id: sub.id, number: sub.number, status: live ? sub.status : "EXPIRED", interval: sub.interval, startedAt: sub.startedAt, currentPeriodStart: sub.currentPeriodStart, currentPeriodEnd: sub.currentPeriodEnd, trialEndsAt: sub.trialEndsAt,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd, pendingPlan: sub.pendingPlan ? { id: sub.pendingPlan.id, name: sub.pendingPlan.name, interval: sub.pendingInterval ?? sub.interval } : null,
    } : null,
    pendingInvoice: pending ? toInvoiceDto(pending) : null,
    trialAvailable: !sub?.trialUsed,
    usage: { services: { used: usage.services, max: plan.maxServices }, staff: { used: usage.staff, max: plan.maxStaff } },
    invoices: invoices.map(toInvoiceDto),
  };
};

const listInvoices = async (providerId: string, q: { page?: string; limit?: string }) => {
  const pagination = getPagination(q);
  const where = { providerId };
  const [rows, total] = await Promise.all([
    prisma.subscriptionInvoice.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.subscriptionInvoice.count({ where }),
  ]);
  return { items: rows.map(toInvoiceDto), meta: paginationMeta(pagination, total) };
};

/** Credit for the unused part of what the provider already paid for the current period. */
const unusedCredit = async (sub: Subscription, now: Date): Promise<number> => {
  const paid = await prisma.subscriptionInvoice.findFirst({ where: { subscriptionId: sub.id, status: "PAID", periodStart: { lte: now }, periodEnd: { gt: now }, amount: { gt: 0 } }, orderBy: { periodStart: "desc" } });
  if (!paid) return 0;
  const total = paid.periodEnd.getTime() - paid.periodStart.getTime();
  const left = Math.max(0, paid.periodEnd.getTime() - now.getTime());
  return Math.floor((cents(num(paid.amount)) * left) / total);
};

const subscribe = async (providerId: string, input: { planId: string; interval: BillingInterval }) => {
  const plan = await prisma.plan.findUnique({ where: { id: input.planId } });
  if (!plan || !plan.isActive) throw new AppError("That plan is not available", 404);
  // choosing the free plan = leaving the paid one at the end of the period
  if (plan.isDefault) return cancel(providerId, "Switched to the free plan");

  const now = new Date();
  const sub = await loadSubscription(providerId);
  const live = sub && isLive(sub, now) ? sub : null;

  if (live && live.planId === plan.id && live.interval === input.interval && live.status === "ACTIVE") {
    if (live.cancelAtPeriodEnd) return resume(providerId);
    throw new AppError(`You are already on the ${plan.name} plan (${input.interval.toLowerCase()})`, 409);
  }
  const pendingInvoice = await prisma.subscriptionInvoice.findFirst({ where: { providerId, status: "PENDING" } });
  if (pendingInvoice) throw new AppError(`Invoice ${pendingInvoice.number} is still waiting for payment. Pay it first, or ask support to cancel it`, 409);

  // whatever the route (new, trial, upgrade, downgrade) the provider's current usage has to fit the plan they are moving to
  const fits = await checkFits(providerId, plan);
  if (!fits.ok) throw new AppError(`You can't move to ${plan.name} yet: ${fits.problems.join(" and ")}. Remove the extras first.`, 409);

  // a first paid plan may start with a free trial (once per provider, ever)
  const trial = plan.trialDays > 0 && !sub?.trialUsed && priceOf(plan, input.interval) > 0;
  const ensureRow = async (data: { status: "EXPIRED" | "TRIALING"; start: Date; end: Date }) =>
    sub
      ? prisma.subscription.update({ where: { id: sub.id }, data: { planId: plan.id, interval: input.interval, status: data.status, currentPeriodStart: data.start, currentPeriodEnd: data.end, trialEndsAt: data.status === "TRIALING" ? data.end : null, cancelAtPeriodEnd: false, cancelledAt: null, cancelReason: null, pendingPlanId: null, pendingInterval: null, ...(data.status === "TRIALING" ? { trialUsed: true } : {}) } })
      : prisma.subscription.create({ data: { providerId, planId: plan.id, interval: input.interval, status: data.status, currentPeriodStart: data.start, currentPeriodEnd: data.end, trialEndsAt: data.status === "TRIALING" ? data.end : null, trialUsed: data.status === "TRIALING" } });

  if (!live || live.status === "TRIALING") {
    if (trial && !live) {
      const end = new Date(now.getTime() + plan.trialDays * DAY_MS);
      await ensureRow({ status: "TRIALING", start: now, end });
      await notifySubscription(providerId, "trial_started", `Your ${plan.name} trial has started`, `Enjoy ${plan.trialDays} days of ${plan.name}. We'll charge ${priceOf(plan, input.interval).toFixed(2)} when the trial ends unless you cancel.`);
      return getMine(providerId);
    }
    // paying during a trial keeps the trial running until the payment is confirmed (manual mode); otherwise a fresh row waits, inactive, for its first payment
    const row = live ?? await ensureRow({ status: "EXPIRED", start: now, end: now });
    const inv = await chargeAndRecord({ providerId, subscriptionId: row.id, plan, interval: input.interval, periodStart: now, note: live ? "Trial converted to a paid plan" : undefined });
    if (inv.status === "PAID") await notifySubscription(providerId, "activated", `${plan.name} plan activated`, `Thanks! Your ${plan.name} plan is active until ${addPeriod(now, input.interval).toDateString()}.`);
    return getMine(providerId);
  }

  // live, paid, ACTIVE: upgrade now (with credit) or schedule a downgrade for the next renewal
  const curMonthly = monthlyEquivalent(live.plan, live.interval);
  const newMonthly = monthlyEquivalent(plan, input.interval);
  if (newMonthly > curMonthly + 0.005) {
    const credit = await unusedCredit(live, now);
    const inv = await chargeAndRecord({ providerId, subscriptionId: live.id, plan, interval: input.interval, periodStart: now, creditCents: credit, note: `Upgrade from ${live.plan.name}` });
    if (inv.status === "PAID") await notifySubscription(providerId, "upgraded", `Upgraded to ${plan.name}`, `Your ${plan.name} plan is active now. ${num(inv.credit) > 0 ? `We credited ${num(inv.credit).toFixed(2)} for the unused time on ${live.plan.name}.` : ""}`);
    return getMine(providerId);
  }
  await prisma.subscription.update({ where: { id: live.id }, data: { pendingPlanId: plan.id, pendingInterval: input.interval, cancelAtPeriodEnd: false } });
  await notifySubscription(providerId, "downgrade_scheduled", `Plan change scheduled`, `You'll move to ${plan.name} on ${live.currentPeriodEnd.toDateString()}. Until then you keep ${live.plan.name}.`, { email: false });
  return getMine(providerId);
};

const cancel = async (providerId: string, reason?: string) => {
  const now = new Date();
  const sub = await loadSubscription(providerId);
  if (!sub || !isLive(sub, now)) throw new AppError("You are on the free plan — there is nothing to cancel", 409);
  if (sub.cancelAtPeriodEnd && sub.status === "ACTIVE") throw new AppError("Your subscription is already set to end at the end of the period", 409);
  const clean = reason ? stripHtml(reason).trim().slice(0, 300) : null;
  if (sub.status === "TRIALING") {
    await prisma.subscription.update({ where: { id: sub.id }, data: { status: "CANCELLED", cancelledAt: now, currentPeriodEnd: now, cancelReason: clean, pendingPlanId: null, pendingInterval: null } });
    await notifySubscription(providerId, "cancelled", "Trial cancelled", "Your trial ended and you were not charged. You're back on the free plan.");
  } else {
    await prisma.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: true, cancelReason: clean, pendingPlanId: null, pendingInterval: null } });
    await notifySubscription(providerId, "cancel_scheduled", "Subscription will end", `You keep ${sub.plan.name} until ${sub.currentPeriodEnd.toDateString()}, then move to the free plan. You can resume any time before.`);
  }
  return getMine(providerId);
};

const resume = async (providerId: string) => {
  const sub = await loadSubscription(providerId);
  if (!sub || !isLive(sub) || !sub.cancelAtPeriodEnd) throw new AppError("There is no scheduled cancellation to undo", 409);
  await prisma.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: false, cancelReason: null } });
  await notifySubscription(providerId, "resumed", "Subscription resumed", `Your ${sub.plan.name} plan will renew as usual.`, { email: false });
  return getMine(providerId);
};

/** Provider backs out of a manual payment that has not arrived: the pending invoice is voided. */
const voidPending = async (providerId: string, invoiceId: string) => {
  const inv = await prisma.subscriptionInvoice.findFirst({ where: { id: invoiceId, providerId } });
  if (!inv) throw new AppError("Invoice not found", 404);
  const r = await prisma.subscriptionInvoice.updateMany({ where: { id: inv.id, status: "PENDING" }, data: { status: "VOID", note: "Cancelled by the provider" } });
  if (r.count !== 1) throw new AppError(`This invoice is ${inv.status.toLowerCase()} and can't be cancelled`, 409);
  return getMine(providerId);
};

export const subscriptionService = { getMine, listInvoices, subscribe, cancel, resume, voidPending };
export { chargeAndRecord, unusedCredit };
