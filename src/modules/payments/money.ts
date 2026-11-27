import { Prisma } from "../../generated/prisma/client.js";

/** All arithmetic on money is done in integer minor units (cents/poisha) so nothing ever drifts. */
export type Cents = number;
export const toCents = (v: Prisma.Decimal | number | string): Cents => Math.round(Number(v) * 100);
export const fromCents = (c: Cents): Prisma.Decimal => new Prisma.Decimal(c).div(100);
export const num = (v: Prisma.Decimal | number | null | undefined): number => (v === null || v === undefined ? 0 : Number(v));

/**
 * Splits a refund of `refund` (out of `paid`, `alreadyRefunded` before this one) across the parts of the original
 * payment proportionally. Works on cumulative shares so that many partial refunds add up to exactly the original
 * parts, and the LAST part absorbs rounding so the pieces always sum to `refund`.
 */
export const splitRefund = (parts: Cents[], paid: Cents, alreadyRefunded: Cents, refund: Cents): Cents[] => {
  if (paid <= 0) return parts.map(() => 0);
  const out = parts.map((p) => Math.round((p * (alreadyRefunded + refund)) / paid) - Math.round((p * alreadyRefunded) / paid));
  const last = parts.length - 1;
  out[last] = refund - out.slice(0, last).reduce((a, b) => a + b, 0);
  return out;
};
