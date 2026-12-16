import { randomInt, timingSafeEqual } from "node:crypto";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getSetting } from "../platform/platform.service.js";
import { availableToWithdraw } from "./payout.service.js";

/** After this many wrong codes the order can no longer be completed by the provider (support / auto-completion takes over). */
export const MAX_CODE_ATTEMPTS = 5;
export const CASH_NOT_AVAILABLE = "CASH_NOT_AVAILABLE";

export const newCompletionCode = (): string => String(randomInt(0, 10_000)).padStart(4, "0");

const PAID_LIKE = ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"];
/** A job where the 4-digit completion code is shown to the customer and required from the provider/staff to complete (unpaid Cash OR paid Online). */
export const isCashCodeOrder = (o: { paymentMethod: string | null; paymentStatus: string; completionCode: string | null; status: string }): boolean =>
  o.completionCode !== null &&
  (o.status === "CONFIRMED" || o.status === "IN_PROGRESS") &&
  (o.paymentMethod === "CASH" ? !PAID_LIKE.includes(o.paymentStatus) : o.paymentStatus === "PAID");

export const codesMatch = (given: string, expected: string): boolean => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * May this customer pay THIS order to THIS provider in cash? Three guard rails, all adjustable in Settings → Cash:
 *  - the order is not larger than `maxOrderAmount`
 *  - the provider does not owe the platform `maxProviderDue` or more (commission of earlier cash jobs)
 *  - the customer has fewer than `maxNoShows` no-shows inside `noShowWindowDays`
 * The messages are written for the customer and never reveal the provider's balance.
 */
export const assertCashAllowed = async (customerId: string, providerId: string, total: number): Promise<void> => {
  const [cash, { currency }] = await Promise.all([getSetting("cash"), getSetting("general")]);
  const no = (message: string) => new AppError(message, 409, CASH_NOT_AVAILABLE);

  if (cash.maxOrderAmount > 0 && total > cash.maxOrderAmount) throw no(`Cash is available for orders up to ${currency} ${cash.maxOrderAmount}. Please pay this booking by card.`);
  if (cash.maxProviderDue > 0) {
    const { payable } = await availableToWithdraw(prisma, providerId);
    if (Math.max(0, -payable) / 100 >= cash.maxProviderDue) throw no("Cash payment is not available with this provider right now. Please choose another payment method.");
  }
  if (cash.maxNoShows > 0) {
    const since = new Date(Date.now() - cash.noShowWindowDays * 86_400_000);
    const missed = await prisma.order.count({ where: { customerId, status: "NO_SHOW", updatedAt: { gte: since } } });
    if (missed >= cash.maxNoShows) throw no("Cash payment is paused on your account after repeated missed bookings. Please pay by card.");
  }
};
