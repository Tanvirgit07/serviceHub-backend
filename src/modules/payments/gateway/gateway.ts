import type { IncomingHttpHeaders } from "node:http";
import type { PaymentMethod } from "../../../generated/prisma/enums.js";
import { env } from "../../../config/env.js";
import AppError from "../../../errors/AppError.js";
import { SandboxGateway } from "./sandbox.gateway.js";
import { StripeGateway } from "./stripe.gateway.js";
import { SslcommerzGateway } from "./sslcommerz.gateway.js";

/**
 * Everything the payment service needs from a payment provider. A real gateway (SSLCommerz, bKash, Stripe, …) is one
 * more class implementing this interface — see README "Plugging in a real gateway". Nothing else in the code knows
 * which gateway is active.
 */
export interface GatewaySessionInput {
  paymentId: string; paymentNumber: string; orderId: string; orderNumber: string;
  amount: number; currency: string; method: Exclude<PaymentMethod, "CASH">;
  customer: { id: string; name: string; email: string; phone?: string | null };
}
export interface GatewaySession { sessionId: string; checkoutUrl: string; expiresAt: Date }

export type GatewayEventType = "payment.succeeded" | "payment.failed" | "payment.pending" | "refund.succeeded";
/** A gateway notification translated to our vocabulary. `id` is the gateway's own event id (the idempotency key). */
export interface GatewayEvent {
  id: string; type: GatewayEventType; occurredAt: Date;
  /** OUR payment id (the gateway echoes the metadata we gave it when creating the session) */
  paymentId: string;
  /** the gateway's transaction id */
  gatewayRef?: string; fee?: number; failureReason?: string;
  /** what the gateway says was paid; when present it must match the payment (a mismatch is ignored, never booked) */
  amount?: number; currency?: string;
  /** how the customer paid, for display ("bKash", "Visa card ••••1111"); optional */
  channel?: string;
}
export interface GatewayRefundInput { paymentId: string; gatewayRef: string; amount: number; currency: string; reason: string; /** same key ⇒ same refund, never twice */ idempotencyKey: string }

export interface PaymentGateway {
  readonly name: string;
  createSession(input: GatewaySessionInput): Promise<GatewaySession>;
  /** Throws an AppError(401) unless the request really comes from the gateway. */
  verifyWebhook(rawBody: Buffer, headers: IncomingHttpHeaders): void;
  /** Throws an AppError(400) when the body is not a notification we understand; `null` = understood but irrelevant to us (acknowledge, do nothing). */
  parseEvent(rawBody: Buffer): GatewayEvent | null | Promise<GatewayEvent | null>;
  /**
   * Optional: ask the gateway for the current state of a session (used when the webhook is late or lost).
   * Returns the event the gateway WOULD have sent, or null while the customer has not finished paying.
   */
  lookup?(sessionId: string): Promise<GatewayEvent | null>;
  /** Throws when the gateway refuses; resolves with the gateway's refund id. */
  refund(input: GatewayRefundInput): Promise<{ ref: string }>;
}

const build = (name: string): PaymentGateway => {
  if (name === "stripe") return new StripeGateway({ secretKey: env.payments.stripe.secretKey, webhookSecret: env.payments.stripe.webhookSecret, toleranceSeconds: env.payments.webhookToleranceSeconds, appUrl: env.appUrl });
  if (name === "sslcommerz") return new SslcommerzGateway({ ...env.payments.sslcommerz, appUrl: env.appUrl, apiPublicUrl: env.apiPublicUrl, ipnPublicUrl: env.webhookPublicUrl });
  return new SandboxGateway({ secret: env.payments.webhookSecret, toleranceSeconds: env.payments.webhookToleranceSeconds, appUrl: env.appUrl });
};

/** Every enabled gateway, by name (PAYMENT_GATEWAYS). Each payment remembers its gateway, so webhooks, look-ups and refunds go to the right one. */
let registry = new Map<string, PaymentGateway>(env.payments.gateways.map((n) => [n, build(n)]));
let primary = env.payments.gateway;

/** The named gateway, or the default one (the first in PAYMENT_GATEWAYS). Throws 400 for a gateway that is not enabled. */
export const getGateway = (name?: string): PaymentGateway => {
  const g = registry.get(name ?? primary);
  if (!g) throw new AppError("This payment gateway is not available", 400);
  return g;
};
export const findGateway = (name: string): PaymentGateway | undefined => registry.get(name);
export const enabledGateways = (): string[] => [...registry.keys()];
/** Dependency-injection seam: make `gateway` the only (and default) gateway — a real adapter at boot or a test double. Returns the previous default. */
export const setGateway = (gateway: PaymentGateway): PaymentGateway => { const previous = registry.get(primary)!; setGateways([gateway]); return previous; };
/** Test seam for several gateways side by side (the first one is the default). Returns a function that puts the previous setup back. */
export const setGateways = (gateways: PaymentGateway[]): (() => void) => {
  const before = { registry, primary };
  registry = new Map(gateways.map((g) => [g.name, g]));
  primary = gateways[0]!.name;
  return () => { registry = before.registry; primary = before.primary; };
};
