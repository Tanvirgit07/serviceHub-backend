import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Stripe from "stripe";
import { StripeGateway } from "../src/modules/payments/gateway/stripe.gateway.js";

const SECRET = "whsec_test_secret_for_unit_tests";
const PID = "6f1c2c3a-5b7e-4d8a-9a1b-0c2d3e4f5a6b";
const calls: { sessions: Stripe.Checkout.SessionCreateParams[]; refunds: { p: Stripe.RefundCreateParams; o?: Stripe.RequestOptions }[] } = { sessions: [], refunds: [] };
let retrieved: Record<string, unknown> = {};
const fake = {
  checkout: { sessions: { retrieve: async () => retrieved, create: async (p: Stripe.Checkout.SessionCreateParams) => { calls.sessions.push(p); return { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" }; } } },
  refunds: { create: async (p: Stripe.RefundCreateParams, o?: Stripe.RequestOptions) => { calls.refunds.push({ p, o }); return { id: "re_1", status: "succeeded" }; } },
  webhooks: new Stripe("sk_test_dummy").webhooks,
} as unknown as Stripe;
const gw = new StripeGateway({ secretKey: "sk_test_dummy", webhookSecret: SECRET, toleranceSeconds: 300, appUrl: "http://localhost:3000" }, fake);

const body = (type: string, obj: Record<string, unknown>) => Buffer.from(JSON.stringify({ id: `evt_${type}`, type, created: 1_700_000_000, data: { object: obj } }));
const sign = (raw: Buffer, secret = SECRET) => ({ "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload: raw.toString("utf8"), secret }) });
const session = { client_reference_id: PID, payment_intent: "pi_123", payment_status: "paid" };

describe("StripeGateway", () => {
  it("creates a USD checkout session in cents tagged with our payment id", async () => {
    const r = await gw.createSession({ paymentId: PID, paymentNumber: "PAY-1", orderId: "ord-1", orderNumber: "ORD-1", amount: 49.9, currency: "USD", method: "CARD", customer: { id: "c1", name: "A", email: "a@b.co" } });
    assert.equal(r.sessionId, "cs_test_1");
    const p = calls.sessions[0];
    assert.equal(p.mode, "payment");
    assert.equal(p.client_reference_id, PID);
    assert.equal(p.line_items?.[0].price_data?.currency, "usd");
    assert.equal(p.line_items?.[0].price_data?.unit_amount, 4990);
    assert.equal(p.success_url, `http://localhost:3000/checkout/result?payment=${PID}`);
    assert.equal(p.cancel_url, "http://localhost:3000/checkout?order=ord-1");
  });

  it("verifies the Stripe signature (valid, wrong secret, missing)", () => {
    const raw = body("checkout.session.completed", session);
    assert.doesNotThrow(() => gw.verifyWebhook(raw, sign(raw)));
    assert.throws(() => gw.verifyWebhook(raw, sign(raw, "whsec_other")), { statusCode: 401 });
    assert.throws(() => gw.verifyWebhook(raw, {}), { statusCode: 401 });
    assert.throws(() => gw.verifyWebhook(Buffer.from(raw.toString() + " "), sign(raw)), { statusCode: 401 });
  });

  it("maps Stripe events to ours and ignores the rest", () => {
    const ok = gw.parseEvent(body("checkout.session.completed", session))!;
    assert.deepEqual([ok.type, ok.paymentId, ok.gatewayRef], ["payment.succeeded", PID, "pi_123"]);
    assert.equal(gw.parseEvent(body("checkout.session.completed", { ...session, payment_status: "unpaid" }))!.type, "payment.pending");
    assert.equal(gw.parseEvent(body("checkout.session.async_payment_succeeded", session))!.type, "payment.succeeded");
    assert.equal(gw.parseEvent(body("checkout.session.async_payment_failed", session))!.type, "payment.failed");
    assert.equal(gw.parseEvent(body("checkout.session.expired", session))!.type, "payment.failed");
    assert.equal(gw.parseEvent(body("customer.created", { id: "cus_1" })), null);
    assert.equal(gw.parseEvent(body("checkout.session.completed", { client_reference_id: "other-app-123" })), null); // another project on the same account
    assert.throws(() => gw.parseEvent(Buffer.from("not json")), { statusCode: 400 });
  });

  it("refunds against the payment intent, idempotently", async () => {
    const r = await gw.refund({ paymentId: PID, gatewayRef: "pi_123", amount: 10.5, currency: "USD", reason: "changed my mind", idempotencyKey: "rf-1" });
    assert.equal(r.ref, "re_1");
    const c = calls.refunds[0];
    assert.equal(c.p.payment_intent, "pi_123");
    assert.equal(c.p.amount, 1050);
    assert.equal(c.o?.idempotencyKey, "refund-rf-1");
  });

  it("lookup: pull-based status when the webhook is late", async () => {
    retrieved = { id: "cs_1", client_reference_id: PID, payment_intent: "pi_9", payment_status: "paid", status: "complete" };
    const paid = await gw.lookup("cs_1");
    assert.deepEqual([paid?.type, paid?.gatewayRef, paid?.paymentId], ["payment.succeeded", "pi_9", PID]);
    retrieved = { id: "cs_1", client_reference_id: PID, payment_status: "unpaid", status: "open" };
    assert.equal(await gw.lookup("cs_1"), null);
    retrieved = { id: "cs_1", client_reference_id: PID, payment_status: "unpaid", status: "expired" };
    assert.equal((await gw.lookup("cs_1"))?.type, "payment.failed");
  });
});
