import type { IncomingHttpHeaders } from "node:http";
import type { PaymentMethod } from "../../../generated/prisma/enums.js";
import { env } from "../../../config/env.js";
import { SandboxGateway } from "./sandbox.gateway.js";

/**
 * Everything the payment service needs from a payment provider. A real gateway (SSLCommerz, bKash, Stripe, …) is one
 * more class implementing this interface — see README "Plugging in a real gateway". Nothing else in the code knows
 * which gateway is active.
 */
export interface GatewaySessionInput {
  paymentId: string; paymentNumber: string; orderNumber: string;
  amount: number; currency: string; method: Exclude<PaymentMethod, "CASH">;
  customer: { id: string; name: string; email: string };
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
}
export interface GatewayRefundInput { paymentId: string; gatewayRef: string; amount: number; currency: string; reason: string; /** same key ⇒ same refund, never twice */ idempotencyKey: string }

export interface PaymentGateway {
  readonly name: string;
  createSession(input: GatewaySessionInput): Promise<GatewaySession>;
  /** Throws an AppError(401) unless the request really comes from the gateway. */
  verifyWebhook(rawBody: Buffer, headers: IncomingHttpHeaders): void;
  /** Throws an AppError(400) when the body is not a notification we understand. */
  parseEvent(rawBody: Buffer): GatewayEvent;
  /** Throws when the gateway refuses; resolves with the gateway's refund id. */
  refund(input: GatewayRefundInput): Promise<{ ref: string }>;
}

let active: PaymentGateway = new SandboxGateway({ secret: env.payments.webhookSecret, toleranceSeconds: env.payments.webhookToleranceSeconds, appUrl: env.appUrl });
export const getGateway = (): PaymentGateway => active;
/** Dependency-injection seam: swap the gateway (a real adapter at boot, or a failing double in tests). Returns the previous one. */
export const setGateway = (gateway: PaymentGateway): PaymentGateway => { const previous = active; active = gateway; return previous; };
