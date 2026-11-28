import type { IncomingHttpHeaders } from "node:http";
import Stripe from "stripe";
import AppError from "../../../errors/AppError.js";
import { toCents } from "../money.js";
import type { GatewayEvent, GatewayRefundInput, GatewaySession, GatewaySessionInput, PaymentGateway } from "./gateway.js";

const SESSION_MINUTES = 31; // Stripe requires 30 min – 24 h
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The Stripe events we subscribe to (Dashboard → Webhooks, or `stripe listen --events ...`). */
export const STRIPE_EVENTS = ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "checkout.session.expired"] as const;

/**
 * Stripe Checkout (hosted page). We create a Checkout Session per attempt, tag it with OUR payment id and let Stripe
 * redirect the customer back to the website. Money is only booked from the signed webhook (never from the redirect).
 * Test mode: use `sk_test_…` keys — no real money moves.
 */
export class StripeGateway implements PaymentGateway {
  readonly name = "stripe";
  private readonly stripe: Stripe;
  constructor(private readonly cfg: { secretKey: string; webhookSecret: string; toleranceSeconds: number; appUrl: string }, client?: Stripe) {
    this.stripe = client ?? new Stripe(cfg.secretKey, { maxNetworkRetries: 2, timeout: 20_000 });
  }

  async createSession(input: GatewaySessionInput): Promise<GatewaySession> {
    const expiresAt = new Date(Date.now() + SESSION_MINUTES * 60_000);
    const session = await this.stripe.checkout.sessions.create({
      mode: "payment",
      client_reference_id: input.paymentId,
      customer_email: input.customer.email,
      line_items: [{ quantity: 1, price_data: { currency: input.currency.toLowerCase(), unit_amount: toCents(input.amount), product_data: { name: `Order ${input.orderNumber}`, description: "ServiceHub booking" } } }],
      metadata: { paymentId: input.paymentId, paymentNumber: input.paymentNumber, orderNumber: input.orderNumber },
      payment_intent_data: { metadata: { paymentId: input.paymentId, orderNumber: input.orderNumber }, description: `ServiceHub ${input.orderNumber}` },
      expires_at: Math.floor(expiresAt.getTime() / 1000),
      success_url: `${this.cfg.appUrl}/checkout/result?payment=${encodeURIComponent(input.paymentId)}`,
      cancel_url: `${this.cfg.appUrl}/checkout?order=${encodeURIComponent(input.orderId)}`,
    });
    if (!session.url) throw new Error("Stripe returned no checkout URL");
    return { sessionId: session.id, checkoutUrl: session.url, expiresAt };
  }

  verifyWebhook(rawBody: Buffer, headers: IncomingHttpHeaders): void {
    const sig = headers["stripe-signature"];
    const header = Array.isArray(sig) ? sig[0] : sig;
    if (!header) throw new AppError("Invalid webhook signature", 401);
    try { this.stripe.webhooks.constructEvent(rawBody, header, this.cfg.webhookSecret, this.cfg.toleranceSeconds); } catch { throw new AppError("Invalid webhook signature", 401); }
  }

  /** Events we do not act on return `null` → acknowledged with 200 so Stripe does not keep retrying them. */
  parseEvent(rawBody: Buffer): GatewayEvent | null {
    let event: Stripe.Event;
    try { event = JSON.parse(rawBody.toString("utf8")) as Stripe.Event; } catch { throw new AppError("Webhook body is not valid JSON", 400); }
    if (!event?.id || !event.type) throw new AppError("Unrecognised webhook event", 400);
    if (!(STRIPE_EVENTS as readonly string[]).includes(event.type)) return null;

    const s = event.data.object as Stripe.Checkout.Session;
    const paymentId = s.client_reference_id ?? s.metadata?.paymentId ?? "";
    // A checkout session without OUR payment id belongs to something else on the same Stripe account → acknowledge and ignore (a 4xx would make Stripe retry it for days).
    if (!UUID.test(paymentId)) return null;
    const gatewayRef = typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id;
    const base = { id: event.id, occurredAt: new Date(event.created * 1000), paymentId, gatewayRef, ...(typeof s.amount_total === "number" ? { amount: s.amount_total / 100, currency: s.currency?.toUpperCase() } : {}) };

    switch (event.type) {
      case "checkout.session.completed":
        // "unpaid" = a delayed method (bank debit…) that is still processing → wait for async_payment_*
        return { ...base, type: s.payment_status === "paid" || s.payment_status === "no_payment_required" ? "payment.succeeded" : "payment.pending" };
      case "checkout.session.async_payment_succeeded":
        return { ...base, type: "payment.succeeded" };
      case "checkout.session.async_payment_failed":
        return { ...base, type: "payment.failed", failureReason: "The payment was not completed" };
      default: // checkout.session.expired
        return { ...base, type: "payment.failed", failureReason: "The checkout session expired before payment" };
    }
  }

  /** Pull-based twin of the webhook: what does Stripe say about this Checkout Session right now? */
  async lookup(sessionId: string): Promise<GatewayEvent | null> {
    const s = await this.stripe.checkout.sessions.retrieve(sessionId);
    const paymentId = s.client_reference_id ?? s.metadata?.paymentId ?? "";
    if (!UUID.test(paymentId)) return null;
    const gatewayRef = typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id;
    const base = { occurredAt: new Date(), paymentId, gatewayRef };
    if (s.payment_status === "paid" || s.payment_status === "no_payment_required") return { ...base, id: `lookup_${s.id}_paid`, type: "payment.succeeded" };
    if (s.status === "expired") return { ...base, id: `lookup_${s.id}_expired`, type: "payment.failed", failureReason: "The checkout session expired before payment" };
    return null; // still open: the customer has not paid (yet)
  }

  async refund(input: GatewayRefundInput): Promise<{ ref: string }> {
    const refund = await this.stripe.refunds.create(
      { payment_intent: input.gatewayRef, amount: toCents(input.amount), reason: "requested_by_customer", metadata: { paymentId: input.paymentId, note: input.reason.slice(0, 200) } },
      { idempotencyKey: `refund-${input.idempotencyKey}` },
    );
    if (refund.status === "failed" || refund.status === "canceled") throw new Error(`Stripe refund ${refund.status}`);
    return { ref: refund.id };
  }
}
