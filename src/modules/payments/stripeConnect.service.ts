import Stripe from "stripe";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { toCents } from "./money.js";

const getStripe = (): Stripe => {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) throw new AppError("STRIPE_SECRET_KEY is not configured on the server.", 503);
  return new Stripe(key, { maxNetworkRetries: 2, timeout: 20_000 });
};

export const isStripeConnectConfigured = () => Boolean(process.env.STRIPE_SECRET_KEY?.trim());

const requireBusiness = async (accountId: string) => {
  const biz = await prisma.businessProfile.findUnique({
    where: { accountId },
    include: { account: { select: { id: true, email: true, name: true } } },
  });
  if (!biz) throw new AppError("Create your business profile first before connecting Stripe.", 400);
  return biz;
};

const getStatus = async (accountId: string) => {
  const biz = await prisma.businessProfile.findUnique({
    where: { accountId },
    select: { id: true, stripeAccountId: true, stripeOnboarded: true },
  });
  if (!biz) {
    return { configured: isStripeConnectConfigured(), connected: false, onboarded: false, stripeAccountId: null, payoutsEnabled: false, chargesEnabled: false };
  }
  if (!biz.stripeAccountId || !isStripeConnectConfigured()) {
    return {
      configured: isStripeConnectConfigured(),
      connected: Boolean(biz.stripeAccountId),
      onboarded: biz.stripeOnboarded,
      stripeAccountId: biz.stripeAccountId,
      payoutsEnabled: biz.stripeOnboarded,
      chargesEnabled: biz.stripeOnboarded,
    };
  }

  try {
    const stripe = getStripe();
    const acc = await stripe.accounts.retrieve(biz.stripeAccountId);
    const onboarded = Boolean(acc.details_submitted && (acc.payouts_enabled || acc.capabilities?.transfers === "active"));
    if (onboarded !== biz.stripeOnboarded) {
      await prisma.businessProfile.update({ where: { id: biz.id }, data: { stripeOnboarded: onboarded } });
    }
    return {
      configured: true,
      connected: true,
      onboarded,
      stripeAccountId: biz.stripeAccountId,
      payoutsEnabled: Boolean(acc.payouts_enabled),
      chargesEnabled: Boolean(acc.charges_enabled),
    };
  } catch {
    return {
      configured: true,
      connected: Boolean(biz.stripeAccountId),
      onboarded: biz.stripeOnboarded,
      stripeAccountId: biz.stripeAccountId,
      payoutsEnabled: biz.stripeOnboarded,
      chargesEnabled: biz.stripeOnboarded,
    };
  }
};

const createOnboardingLink = async (accountId: string) => {
  const stripe = getStripe();
  const biz = await requireBusiness(accountId);
  let stripeAccountId = biz.stripeAccountId;

  if (!stripeAccountId) {
    try {
      const acc = await stripe.accounts.create({
        type: "express",
        email: biz.account.email,
        business_profile: { name: biz.businessName },
        capabilities: { transfers: { requested: true } },
        metadata: { businessId: biz.id, providerId: accountId },
      });
      stripeAccountId = acc.id;
      await prisma.businessProfile.update({ where: { id: biz.id }, data: { stripeAccountId } });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Could not create Stripe Connect account";
      throw new AppError(`Stripe Connect error: ${msg}`, 502);
    }
  }

  const base = env.appUrl.replace(/\/+$/, "");
  const link = await stripe.accountLinks.create({
    account: stripeAccountId,
    refresh_url: `${base}/provider/p_payouts?stripe=refresh`,
    return_url: `${base}/provider/p_payouts?stripe=return`,
    type: "account_onboarding",
  });
  return { url: link.url, stripeAccountId };
};

const createDashboardLink = async (accountId: string) => {
  const stripe = getStripe();
  const biz = await requireBusiness(accountId);
  if (!biz.stripeAccountId) throw new AppError("Connect your Stripe account first.", 400);
  const login = await stripe.accounts.createLoginLink(biz.stripeAccountId);
  return { url: login.url };
};

/** Transfers `amount` from the Platform Stripe balance to the Provider's Connected Express account. */
const transferToProvider = async (input: {
  providerId: string;
  amount: number;
  currency: string;
  payoutNumber: string;
}): Promise<{ gateway: string; reference: string } | null> => {
  if (!isStripeConnectConfigured()) return null;
  const biz = await prisma.businessProfile.findUnique({
    where: { accountId: input.providerId },
    select: { stripeAccountId: true, stripeOnboarded: true },
  });
  if (!biz?.stripeAccountId || !biz.stripeOnboarded) return null;

  const stripe = getStripe();
  const baseParams = {
    amount: toCents(input.amount),
    currency: input.currency.toLowerCase(),
    destination: biz.stripeAccountId,
    transfer_group: input.payoutNumber,
    description: `ServiceHub Payout ${input.payoutNumber}`,
  };

  try {
    const transfer = await stripe.transfers.create(baseParams);
    return { gateway: "stripe_connect", reference: transfer.id };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Stripe transfer failed";
    // In Test Mode (and fresh live charges), Stripe holds funds in "pending" for ~2 days.
    // Passing `source_transaction` (the charge id) lets Stripe transfer immediately against that pending charge.
    if (/insufficient.*funds|available/i.test(msg)) {
      const recentPayment = await prisma.payment.findFirst({
        where: { providerId: input.providerId, gateway: "stripe", status: "PAID", gatewayRef: { not: null } },
        orderBy: { paidAt: "desc" },
        select: { gatewayRef: true },
      });
      if (recentPayment?.gatewayRef) {
        try {
          const pi = await stripe.paymentIntents.retrieve(recentPayment.gatewayRef, {
            expand: ["latest_charge.balance_transaction"],
          });
          const charge = typeof pi.latest_charge === "object" ? pi.latest_charge : null;
          if (charge?.id) {
            const bt = typeof charge.balance_transaction === "object" ? charge.balance_transaction : null;
            let transferAmount = baseParams.amount;
            let transferCurrency = baseParams.currency;
            if (bt && bt.currency && bt.currency !== baseParams.currency && charge.amount > 0) {
              transferCurrency = bt.currency;
              transferAmount = Math.min(bt.net, Math.round(baseParams.amount * (bt.amount / charge.amount)));
            }
            const transfer = await stripe.transfers.create({
              ...baseParams,
              amount: transferAmount,
              currency: transferCurrency,
              source_transaction: charge.id,
            });
            return { gateway: "stripe_connect", reference: transfer.id };
          }
        } catch (retryErr) {
          const retryMsg = retryErr instanceof Error ? retryErr.message : msg;
          throw new AppError(`Stripe transfer failed: ${retryMsg}`, 502);
        }
      }
    }
    throw new AppError(`Stripe transfer failed: ${msg}`, 502);
  }
};

export const stripeConnectService = {
  getStatus,
  createOnboardingLink,
  createDashboardLink,
  transferToProvider,
};
