import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { channelLabel, SslcommerzGateway } from "../src/modules/payments/gateway/sslcommerz.gateway.js";

const PID = "6f1c2c3a-5b7e-4d8a-9a1b-0c2d3e4f5a6b";
const OID = "9a8b7c6d-1111-4222-8333-444455556666";
const calls: { url: string; init?: RequestInit }[] = [];
let answers: Record<string, unknown> = {};
const fakeFetch = (async (url: string, init?: RequestInit) => {
  calls.push({ url, init });
  const key = Object.keys(answers).find((k) => url.includes(k));
  return new Response(JSON.stringify(key ? answers[key] : {}), { status: 200 });
}) as unknown as typeof fetch;
const gw = (over = {}) => new SslcommerzGateway({ storeId: "store1", storePassword: "secret@ssl", live: false, appUrl: "http://localhost:3000", apiPublicUrl: "http://localhost:5100", ...over }, fakeFetch);
const form = (o: Record<string, string>) => Buffer.from(new URLSearchParams(o).toString());
const valid = { status: "VALID", value_a: PID, bank_tran_id: "BANK123", currency_type: "USD", currency_amount: "55.00", amount: "6600.00", currency: "BDT" };

describe("SslcommerzGateway", () => {
  it("creates a hosted session: form-encoded, our ids in value_a/b, return URLs on the API, IPN only when public", async () => {
    answers = { "gwprocess/v4/api.php": { status: "SUCCESS", sessionkey: "SESSKEY", GatewayPageURL: "https://sandbox.sslcommerz.com/EasyCheckOut/abc" } };
    const input = { paymentId: PID, paymentNumber: "PAY-70005", orderId: OID, orderNumber: "ORD-10005", amount: 55, currency: "usd", method: "CARD" as const, customer: { id: "c", name: "A", email: "a@b.co", phone: "01711111111" } };
    const r = await gw().createSession(input);
    assert.deepEqual([r.sessionId, r.checkoutUrl], ["SESSKEY", "https://sandbox.sslcommerz.com/EasyCheckOut/abc"]);
    const p = new URLSearchParams(String(calls.at(-1)!.init!.body));
    assert.equal(calls.at(-1)!.url, "https://sandbox.sslcommerz.com/gwprocess/v4/api.php");
    assert.deepEqual([p.get("total_amount"), p.get("currency"), p.get("value_a"), p.get("value_b"), p.get("cus_phone")], ["55.00", "USD", PID, OID, "01711111111"]);
    assert.ok(p.get("tran_id")!.startsWith("PAY-70005-") && p.get("tran_id")!.length <= 30);
    assert.equal(p.get("success_url"), "http://localhost:5100/api/v1/payments/sslcommerz/return?outcome=success");
    assert.equal(p.get("ipn_url"), null, "localhost cannot receive an IPN");
    await gw({ apiPublicUrl: "https://abc.ngrok-free.app" }).createSession(input);
    assert.equal(new URLSearchParams(String(calls.at(-1)!.init!.body)).get("ipn_url"), "https://abc.ngrok-free.app/api/v1/payments/sslcommerz/ipn");
    // browser links stay on localhost while the IPN uses its own public base (the ngrok-in-development case)
    await gw({ ipnPublicUrl: "https://abc.ngrok-free.app" }).createSession(input);
    const split = new URLSearchParams(String(calls.at(-1)!.init!.body));
    assert.equal(split.get("success_url"), "http://localhost:5100/api/v1/payments/sslcommerz/return?outcome=success");
    assert.equal(split.get("ipn_url"), "https://abc.ngrok-free.app/api/v1/payments/sslcommerz/ipn");
    await gw({ live: true }).createSession(input);
    assert.equal(calls.at(-1)!.url, "https://securepay.sslcommerz.com/gwprocess/v4/api.php");
  });

  it("surfaces a refused session", async () => {
    answers = { "gwprocess/v4/api.php": { status: "FAILED", failedreason: "Invalid Information" } };
    await assert.rejects(gw().createSession({ paymentId: PID, paymentNumber: "P", orderId: OID, orderNumber: "O", amount: 1, currency: "BDT", method: "CARD", customer: { id: "c", name: "A", email: "a@b.co" } }), /Invalid Information/);
  });

  it("never believes a post on its own: a paid event exists only if the validation API says so", async () => {
    answers = { "validationserverAPI.php": valid };
    const ev = (await gw().parseEvent(form({ status: "VALID", val_id: "VAL1", tran_id: "x" })))!;
    assert.deepEqual([ev.type, ev.paymentId, ev.gatewayRef, ev.amount, ev.currency, ev.id], ["payment.succeeded", PID, "BANK123", 55, "USD", "ssl_VAL1"]);
    assert.match(calls.at(-1)!.url, /val_id=VAL1/);
    assert.match(calls.at(-1)!.url, /store_passwd=secret%40ssl/);
    // forged post: claims VALID, SSLCOMMERZ says no
    answers = { "validationserverAPI.php": { status: "INVALID_TRANSACTION" } };
    assert.equal(await gw().parseEvent(form({ status: "VALID", val_id: "FAKE" })), null);
    // a validated transaction of someone else's order (no / foreign value_a)
    answers = { "validationserverAPI.php": { ...valid, value_a: "not-ours" } };
    assert.equal(await gw().parseEvent(form({ status: "VALID", val_id: "V2" })), null);
    // failed / cancelled / expired / no val_id → ignored, never applied
    for (const status of ["FAILED", "CANCELLED", "EXPIRED", "UNATTEMPTED"]) assert.equal(await gw().parseEvent(form({ status, val_id: "V3" })), null, status);
    assert.equal(await gw().parseEvent(form({ status: "VALID" })), null);
    assert.equal(await gw().parseEvent(Buffer.from("")), null);
  });

  it("names how the customer paid (bKash, cards, Bangla QR, banks) from the validation answer", async () => {
    assert.equal(channelLabel({ card_type: "BKASH-BKash", card_brand: "MOBILEBANKING", card_issuer: "BKash Mobile Banking", card_category: "MOBILE" }), "bKash");
    assert.equal(channelLabel({ card_type: "NAGAD-Nagad", card_brand: "MOBILEBANKING" }), "Nagad");
    assert.equal(channelLabel({ card_type: "VISA-Dutch Bangla", card_brand: "VISA", card_no: "411111XXXXXX1111" }), "Visa card ••••1111");
    assert.equal(channelLabel({ card_type: "MASTER-City Bank", card_brand: "MASTERCARD" }), "Mastercard card");
    assert.equal(channelLabel({ card_type: "BANGLAQR-Bangla QR", card_brand: "BQR" }), "Bangla QR");
    assert.equal(channelLabel({ card_type: "ISLAMIBANKBD-Islami Bank", card_brand: "INTERNETBANKING", card_issuer: "Islami Bank Bangladesh" }), "Islami Bank Bangladesh (internet banking)");
    assert.equal(channelLabel({}), undefined);
    answers = { "validationserverAPI.php": { ...valid, card_type: "BKASH-BKash", card_brand: "MOBILEBANKING" } };
    assert.equal((await gw().parseEvent(form({ status: "VALID", val_id: "VCH" })))?.channel, "bKash");
  });

  it("reads JSON bodies too and only trusts uuid-shaped ids for the browser redirect", () => {
    assert.deepEqual(gw().readReturn(Buffer.from(JSON.stringify({ value_a: PID, value_b: OID }))), { paymentId: PID, orderId: OID });
    assert.deepEqual(gw().readReturn(form({ value_a: "https://evil.example", value_b: "../x" })), {});
  });

  it("lookup: finds a paid session (flat answer or element list) and validates it; unpaid → null", async () => {
    answers = { "merchantTransIDvalidationAPI.php": { status: "PENDING", val_id: "" } };
    assert.equal(await gw().lookup("S1"), null);
    answers = { "merchantTransIDvalidationAPI.php": { status: "VALID", val_id: "V9" }, "validationserverAPI.php": valid };
    assert.equal((await gw().lookup("S1"))?.type, "payment.succeeded");
    answers = { "merchantTransIDvalidationAPI.php": { element: [{ status: "FAILED", val_id: "" }, { status: "VALIDATED", val_id: "V9" }] }, "validationserverAPI.php": valid };
    assert.equal((await gw().lookup("S1"))?.paymentId, PID);
  });

  it("refund: BDT only, stable unique refund id, success/processing ok, failure throws", async () => {
    answers = { "merchantTransIDvalidationAPI.php": { APIConnect: "DONE", status: "success", refund_ref_id: "RREF1" } };
    const input = { paymentId: PID, gatewayRef: "BANK123", amount: 10.5, currency: "BDT", reason: "changed my mind", idempotencyKey: "rf-1" };
    assert.equal((await gw().refund(input)).ref, "RREF1");
    const u = new URL(calls.at(-1)!.url);
    assert.deepEqual([u.searchParams.get("bank_tran_id"), u.searchParams.get("refund_amount")], ["BANK123", "10.50"]);
    const id1 = u.searchParams.get("refund_trans_id")!;
    await gw().refund(input);
    assert.equal(new URL(calls.at(-1)!.url).searchParams.get("refund_trans_id"), id1, "same refund → same id");
    assert.ok(id1.length <= 30);
    await assert.rejects(gw().refund({ ...input, currency: "USD" }), /BDT/);
    answers = { "merchantTransIDvalidationAPI.php": { APIConnect: "DONE", status: "failed", errorReason: "Already refunded" } };
    await assert.rejects(gw().refund(input), /Already refunded/);
    answers = { "merchantTransIDvalidationAPI.php": { APIConnect: "FAILED" } };
    await assert.rejects(gw().refund(input), /refused/);
  });
});
