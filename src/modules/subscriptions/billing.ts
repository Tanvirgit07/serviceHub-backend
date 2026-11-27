import { randomUUID } from "node:crypto";
import { env } from "../../config/env.js";

export interface ChargeInput { providerId: string; amountCents: number; currency: string; description: string }
export interface ChargeResult {
  /** PAID: the money arrived. PENDING: an invoice waits for a manual confirmation (bank / bKash transfer). */
  status: "PAID" | "PENDING";
  reference: string | null;
}

/**
 * How subscription money is collected. Two modes (SUBSCRIPTION_BILLING):
 *  - "sandbox": every charge succeeds at once (development, demos, tests). Never use it in production.
 *  - "manual": the invoice is created PENDING; an admin marks it paid after the transfer arrived (Finance → Subscriptions).
 * A real recurring-card gateway plugs in here: implement `BillingProvider` and call `setBilling()` at start-up.
 */
export interface BillingProvider { readonly name: string; charge(input: ChargeInput): Promise<ChargeResult> }

const sandbox: BillingProvider = { name: "sandbox", charge: async () => ({ status: "PAID", reference: `SANDBOX-${randomUUID().slice(0, 8).toUpperCase()}` }) };
const manual: BillingProvider = { name: "manual", charge: async () => ({ status: "PENDING", reference: null }) };

let current: BillingProvider = env.subscriptions.billing === "manual" ? manual : sandbox;
export const getBilling = () => current;
export const setBilling = (b: BillingProvider) => { current = b; };
export const BILLING_MODES = { sandbox, manual };
