import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import { env, parseEnv } from "../src/config/env.js";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";
import { csvCell } from "../src/utils/csv.js";
import { splitRefund } from "../src/modules/payments/money.js";
import { signPayload, verifySignature, SIGNATURE_HEADER } from "../src/modules/payments/webhook.signature.js";
import { decryptDetails, encryptDetails } from "../src/modules/payments/payout.crypto.js";
import { canPay, PAYMENT_TRANSITIONS } from "../src/modules/payments/payment.rules.js";
import { payoutPeriod } from "../src/modules/payments/payout.service.js";
import { resolveCommission } from "../src/modules/payments/commission.service.js";
import { getCommissionRate } from "../src/modules/categories/categories.service.js";
import { getGateway, setGateway, setGateways } from "../src/modules/payments/gateway/gateway.js";
import type { PaymentGateway } from "../src/modules/payments/gateway/gateway.js";
import { SandboxGateway } from "../src/modules/payments/gateway/sandbox.gateway.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;
let admin: Awaited<ReturnType<typeof createAdmin>>;
const uniq = () => Math.random().toString(36).slice(2, 8);
const db = async () => (await import("../src/config/prisma.js")).prisma;
const leftPending: string[] = [];

const PLATFORM = {
  commission: { defaultRate: 10, platformFee: 5, minPayout: 50, payoutSchedule: "weekly", taxRate: 0 },
  booking: { cancellationHours: 24, autoCompleteDays: 3, maxAdvanceDays: 30, requireProviderAccept: true, allowReschedule: true },
  payments: { card: true, bkash: true, nagad: true, cash: true },
  maintenance: { enabled: false, message: "Back soon" },
};
const applyPlatform = async (over: Record<string, unknown> = {}) => {
  for (const [g, v] of Object.entries({ ...PLATFORM, ...over })) assert.equal((await api.patch(`/admin/settings/${g}`, admin.token, v)).status, 200, g);
};

before(async () => {
  if (skip) return;
  server = await startTestServer();
  api = apiClient(server.url);
  admin = await createAdmin("super_admin");
  await applyPlatform();
});
after(async () => {
  if (skip) return;
  await (await db()).businessProfile.updateMany({ where: { id: { in: leftPending } }, data: { status: "REJECTED" } });
  await applyPlatform();
  await server.close();
  await disconnectDb();
});

/* ------------------------------------------ helpers ------------------------------------------ */
const makeWorld = async (o: { price?: number; categoryId?: string } = {}) => {
  const provider = await createAccount("PROVIDER", { name: `Prov ${uniq()}` });
  const biz = await api.put("/provider/business", provider.token, { businessName: `Biz ${uniq()}`, phone: "+880 1711-000000", address: "Road 5, Dhanmondi", city: "Dhaka" });
  assert.equal(biz.status, 200, biz.text);
  leftPending.push(biz.json.data.id);
  const prisma = await db();
  const service = await prisma.service.create({
    data: { providerId: provider.account.id, title: `Svc ${uniq()}`, description: "<p>A long enough description for the payment tests.</p>", price: o.price ?? 100, duration: 60, status: "PUBLISHED", categoryId: o.categoryId },
  });
  const customer = await createAccount("CUSTOMER", { name: `Cust ${uniq()}` });
  const address = await prisma.address.create({ data: { accountId: customer.account.id, label: "Home", line1: "House 1", area: "Banani", city: "Dhaka" } });
  return { provider, service, customer, address, price: o.price ?? 100 };
};
type World = Awaited<ReturnType<typeof makeWorld>>;

/** an order row straight in the database: price 100 + fee 5 = total 105 by default */
const dbOrder = async (w: World, data: Record<string, unknown> = {}) => {
  const start = new Date(Date.now() + 3 * 86_400_000);
  return (await db()).order.create({
    data: {
      customerId: w.customer.account.id, serviceId: w.service.id, providerId: w.provider.account.id, status: "CONFIRMED", scheduledAt: start, endsAt: new Date(start.getTime() + 3_600_000),
      slot: "09:00 – 10:00", durationMinutes: 60, amount: w.price, platformFee: 5, total: w.price + 5, addressId: w.address.id, addressSnapshot: { label: "Home", line1: "House 1", city: "Dhaka" }, ...data,
    } as never,
  });
};
const checkout = (w: World, orderId: string, method = "CARD", who = w.customer) => api.post("/payments/checkout", who.token, { orderId, method });
const sandbox = (w: World, paymentId: string, cardNumber?: string, who = w.customer) => api.post("/payments/sandbox/complete", who.token, { paymentId, ...(cardNumber ? { cardNumber } : {}) });
/** checkout + sandbox success through the API */
const pay = async (w: World, orderId: string, method = "CARD") => {
  const c = await checkout(w, orderId, method);
  assert.equal(c.status, 201, c.text);
  if (method !== "CASH") assert.equal((await sandbox(w, c.json.data.payment.id, "4242 4242 4242 4242")).status, 200);
  return c.json.data.payment as { id: string; [k: string]: any };
};
const act = (w: World, orderId: string, what: "accept" | "start" | "complete") => api.post(`/orders/${orderId}/${what}`, w.provider.token, {});
const complete = async (w: World, orderId: string) => assert.equal((await act(w, orderId, "complete")).status, 200);
const integrity = async () => {
  const r = await api.get("/admin/ledger/integrity", admin.token);
  assert.equal(r.status, 200, r.text);
  return r.json.data as { balanced: boolean; difference: number; totalDebits: number; totalCredits: number; unbalancedTransactions: unknown[]; accounts: { account: string; balance: number }[] };
};
const assertBalanced = async (why: string) => { const i = await integrity(); assert.equal(i.balanced, true, `ledger unbalanced after ${why}: ${JSON.stringify(i)}`); assert.equal(i.difference, 0); assert.deepEqual(i.unbalancedTransactions, []); };
/** debits − credits of every ledger line of one order must be zero */
const orderLedgerNet = async (orderId: string) => {
  const rows = await (await db()).ledgerEntry.findMany({ where: { orderId } });
  return rows.reduce((s, r) => s + (r.direction === "DEBIT" ? 1 : -1) * Math.round(Number(r.amount) * 100), 0);
};
const earnings = async (w: World) => { const r = await api.get("/provider/earnings", w.provider.token); assert.equal(r.status, 200, r.text); return r.json.data; };
const orderOf = async (id: string) => (await db()).order.findUniqueOrThrow({ where: { id } });
const paymentOf = async (id: string) => (await db()).payment.findUniqueOrThrow({ where: { id } });
const method = async (w: World, over: Record<string, unknown> = {}) => {
  const r = await api.post("/provider/payout-methods", w.provider.token, { type: "BANK", label: "City Bank", accountName: "Tanvir Cooling", accountNumber: "1234567890123", bankName: "City Bank", branch: "Gulshan", ...over });
  assert.equal(r.status, 201, r.text);
  return r.json.data as { id: string; [k: string]: any };
};
/** a provider with `amount` withdrawable: paid online and completed */
const fundedWorld = async (price = 100) => {
  const w = await makeWorld({ price });
  const order = await dbOrder(w);
  await pay(w, order.id);
  await complete(w, order.id);
  return { w, order };
};

const evt = (paymentId: string, type: string, extra: { id?: string; created?: string; data?: Record<string, unknown> } = {}) =>
  JSON.stringify({ id: extra.id ?? `evt_${randomUUID()}`, type, created: extra.created ?? new Date().toISOString(), data: { paymentId, ...(type === "payment.succeeded" ? { gatewayRef: `T-${uniq()}${uniq()}` } : {}), ...extra.data } });
const postWebhook = async (raw: string, signature: string | null | undefined = signPayload(env.payments.webhookSecret, raw)) =>
  fetch(`${server.url}/api/v1/payments/webhook`, { method: "POST", headers: { "Content-Type": "application/json", ...(signature ? { [SIGNATURE_HEADER]: signature } : {}) }, body: raw });
const webhook = async (raw: string, signature?: string | null) => { const r = await postWebhook(raw, signature); return { status: r.status, json: await r.json().catch(() => null) as any }; };

/* ------------------------------------------------ units ------------------------------------------------ */
test("money: refunds are split proportionally and always add up", () => {
  assert.deepEqual(splitRefund([1500, 0, 9000], 10500, 0, 2100), [300, 0, 1800]);
  // three partial refunds that together are the whole payment reproduce the original parts exactly
  const parts = [1501, 333, 8666];
  const total = parts.reduce((a, b) => a + b, 0);
  let done = 0; const sums = [0, 0, 0];
  for (const r of [3333, 3333, total - 6666]) { splitRefund(parts, total, done, r).forEach((s, i) => (sums[i] = sums[i]! + s)); done += r; }
  assert.deepEqual(sums, parts);
  assert.equal(splitRefund([100, 100], 0, 0, 5).every((x) => x === 0), true);
});

test("webhook signature: valid, tampered, wrong secret, stale, malformed", () => {
  const secret = "s3cret-s3cret-s3cret-s3cret-s3cret";
  const now = 1_800_000_000;
  const body = '{"id":"evt_1"}';
  const good = signPayload(secret, body, now);
  assert.doesNotThrow(() => verifySignature(secret, body, good, 300, now + 10));
  assert.throws(() => verifySignature(secret, body + " ", good, 300, now), /Invalid webhook signature/);
  assert.throws(() => verifySignature("other", body, good, 300, now), /Invalid webhook signature/);
  assert.throws(() => verifySignature(secret, body, good, 300, now + 301), /window/);
  assert.throws(() => verifySignature(secret, body, good, 300, now - 301), /window/);
  for (const bad of [undefined, "", "t=1", "v1=abcd", `t=${now},v1=zz`, `t=${now},v1=${"0".repeat(64)}`, `t=abc,v1=${"0".repeat(64)}`]) assert.throws(() => verifySignature(secret, body, bad, 300, now), /Invalid webhook signature/);
  // the timestamp is signed: swapping it invalidates the signature
  assert.throws(() => verifySignature(secret, body, good.replace(`t=${now}`, `t=${now + 5}`), 300, now), /Invalid webhook signature/);
});

test("payout details: AES-256-GCM round trip, bound to the owner, tamper-proof", () => {
  const details = { accountName: "A B", accountNumber: "1234567890" };
  const token = encryptDetails(details, "provider-1");
  assert.ok(!token.includes("1234567890") && token.startsWith("v1."));
  assert.deepEqual(decryptDetails(token, "provider-1"), details);
  assert.notEqual(encryptDetails(details, "provider-1"), token, "fresh IV each time");
  assert.throws(() => decryptDetails(token, "provider-2"));
  const parts = token.split(".");
  assert.throws(() => decryptDetails([parts[0], parts[1], parts[2], Buffer.from("x").toString("base64url")].join("."), "provider-1"));
  assert.throws(() => decryptDetails("v9.a.b.c", "provider-1"), /Unsupported/);
});

test("env: payment settings are validated; production needs real keys", () => {
  const base = { DATABASE_URL: "postgresql://u:p@localhost:5432/db", JWT_ACCESS_SECRET: "a", JWT_REFRESH_SECRET: "b" } as NodeJS.ProcessEnv;
  const dev = parseEnv(base);
  assert.equal(dev.payments.gateway, "sandbox");
  assert.equal(dev.payments.payoutEncryptionKey.length, 32);
  assert.equal(parseEnv({ ...base, WEBHOOK_PUBLIC_URL: "https://abc.ngrok-free.app/api/v1/payments/sslcommerz/ipn" }).webhookPublicUrl, "https://abc.ngrok-free.app", "a pasted endpoint is reduced to its origin");
  assert.equal(parseEnv({ ...base, API_PUBLIC_URL: "https://api.example.com/" }).webhookPublicUrl, "https://api.example.com", "defaults to API_PUBLIC_URL");
  assert.throws(() => parseEnv({ ...base, WEBHOOK_PUBLIC_URL: "not a url" }), /WEBHOOK_PUBLIC_URL/);
  assert.throws(() => parseEnv({ ...base, PAYMENT_GATEWAY: "paypal" }), /PAYMENT_GATEWAY\(S\) must be a list of/);
  assert.throws(() => parseEnv({ ...base, PAYMENT_GATEWAY: "stripe" }), /STRIPE_SECRET_KEY/);
  assert.throws(() => parseEnv({ ...base, PAYMENT_GATEWAY: "sslcommerz" }), /SSLCOMMERZ_STORE_ID/);
  const keys = { STRIPE_SECRET_KEY: "sk_test_abc", STRIPE_WEBHOOK_SECRET: "whsec_abc", SSLCOMMERZ_STORE_ID: "store1", SSLCOMMERZ_STORE_PASSWORD: "pw@ssl" };
  const both = parseEnv({ ...base, ...keys, PAYMENT_GATEWAYS: "sslcommerz, stripe" });
  assert.deepEqual([both.payments.gateway, both.payments.gateways], ["sslcommerz", ["sslcommerz", "stripe"]], "the first one is the default");
  assert.throws(() => parseEnv({ ...base, ...keys, PAYMENT_GATEWAYS: "stripe,sslcommerz", STRIPE_SECRET_KEY: "" }), /STRIPE_SECRET_KEY/, "every enabled gateway needs its keys");
  assert.throws(() => parseEnv({ ...base, ...keys, PAYMENT_GATEWAYS: "sandbox,stripe" }), /cannot be combined/);
  assert.throws(() => parseEnv({ ...base, ...keys, NODE_ENV: "production", PAYMENT_WEBHOOK_SECRET: "x".repeat(32), PAYOUT_ENCRYPTION_KEY: "ab".repeat(32), PAYMENT_GATEWAYS: "sslcommerz" }), /SSLCOMMERZ_MODE=live/);
  assert.throws(() => parseEnv({ ...base, PAYOUT_ENCRYPTION_KEY: "short" }), /32 bytes/);
  assert.throws(() => parseEnv({ ...base, NODE_ENV: "production" }), /PAYMENT_WEBHOOK_SECRET is required/);
  assert.throws(() => parseEnv({ ...base, NODE_ENV: "production", PAYMENT_WEBHOOK_SECRET: "x".repeat(32) }), /PAYOUT_ENCRYPTION_KEY is required/);
  const prod = parseEnv({ ...base, NODE_ENV: "production", PAYMENT_WEBHOOK_SECRET: "x".repeat(32), PAYOUT_ENCRYPTION_KEY: "ab".repeat(32) });
  assert.equal(prod.payments.payoutEncryptionKey.toString("hex"), "ab".repeat(32));
  assert.throws(() => parseEnv({ ...base, NODE_ENV: "production", PAYMENT_WEBHOOK_SECRET: "short", PAYOUT_ENCRYPTION_KEY: "ab".repeat(32) }), /at least 32/);
});

test("state machines and payout periods", () => {
  assert.deepEqual(PAYMENT_TRANSITIONS.PENDING, ["PAID", "FAILED"]);
  assert.equal(canPay("REFUNDED", "PAID"), false);
  assert.equal(canPay("PAID", "FAILED"), false);
  assert.equal(canPay("FAILED", "PAID"), true);
  assert.equal(canPay("PAID", "PARTIALLY_REFUNDED"), true);
  const wed = new Date("2026-12-02T10:00:00Z"); // Wednesday
  const tz = "Asia/Dhaka";
  assert.equal(payoutPeriod("weekly", wed, tz).start.toISOString(), "2026-11-29T18:00:00.000Z"); // Monday 30 Nov 00:00 +06
  assert.equal(payoutPeriod("weekly", wed, tz).end.toISOString(), "2026-12-06T18:00:00.000Z");
  assert.equal(payoutPeriod("daily", wed, tz).start.toISOString(), "2026-12-01T18:00:00.000Z");
  assert.equal(payoutPeriod("monthly", wed, tz).end.toISOString(), "2026-12-31T18:00:00.000Z");
  const bi = payoutPeriod("biweekly", wed, tz);
  assert.equal(bi.end.getTime() - bi.start.getTime(), 14 * 86_400_000);
  assert.ok(bi.start <= wed && wed < bi.end);
});

test("csv cells are protected against formula injection", () => {
  assert.equal(csvCell("=1+1"), "'=1+1");
  assert.equal(csvCell("+cmd"), "'+cmd");
  assert.equal(csvCell("-2"), "'-2");
  assert.equal(csvCell("@SUM(A1)"), "'@SUM(A1)");
  assert.equal(csvCell("\tcmd"), "'\tcmd");
  assert.equal(csvCell('a "quoted", value'), '"a ""quoted"", value"');
  assert.equal(csvCell(null), "");
});

/* ---------------------------------------------- happy path ---------------------------------------------- */
test("happy path: checkout → pay → complete → earning → payout, ledger balanced", { skip }, async () => {
  const w = await makeWorld();
  const order = await dbOrder(w);

  const c = await checkout(w, order.id, "CARD");
  assert.equal(c.status, 201, c.text);
  const { payment, session, next } = c.json.data;
  assert.equal(next, "redirect");
  assert.equal(payment.status, "PENDING");
  assert.equal(payment.amount, 105);
  assert.equal(payment.receiptNo, null);
  assert.match(payment.number, /^PAY-\d+$/);
  assert.match(session.checkoutUrl, /\/checkout\/sandbox\?payment=/);
  assert.equal((await orderOf(order.id)).paymentStatus, "PENDING");

  const done = await sandbox(w, payment.id, "4242 4242 4242 4242");
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.data.outcome, "success");
  assert.equal(done.json.data.result.outcome, "processed");
  const paid = done.json.data.payment;
  assert.equal(paid.status, "PAID");
  assert.match(paid.receiptNo, /^RCT-\d+$/);
  assert.equal((await orderOf(order.id)).paymentStatus, "PAID");
  const o = await orderOf(order.id);
  assert.deepEqual([Number(o.commissionRate), Number(o.commissionAmount), Number(o.providerEarning)], [10, 10, 90]);

  // admin sees the commission snapshot
  const detail = await api.get(`/admin/payments/${payment.id}`, admin.token);
  assert.equal(detail.status, 200, detail.text);
  assert.deepEqual(detail.json.data.breakdown, { commissionRate: 10, commission: 10, platformFee: 5, tax: 0, providerEarning: 90 });
  assert.equal(detail.json.data.ledger.length, 3, "tax is 0, so there is no tax line");
  assert.equal(detail.json.data.events.length, 1);
  assert.equal(await orderLedgerNet(order.id), 0);

  // the earning is pending until the order is COMPLETED
  let e = await earnings(w);
  assert.equal(e.balance.pending, 90);
  assert.equal(e.balance.available, 0);
  assert.equal((await api.post("/provider/payout-methods", w.provider.token, {})).status, 400);
  const m = await method(w);
  assert.equal((await api.post("/provider/payouts", w.provider.token, { amount: 60, methodId: m.id })).status, 409, "nothing withdrawable yet");

  await complete(w, order.id);
  e = await earnings(w);
  assert.deepEqual([e.balance.pending, e.balance.available, e.lifetime.earned, e.lifetime.commission, e.lifetime.orders], [0, 90, 90, 10, 1]);
  assert.equal(e.byService[0].title, w.service.title);
  assert.equal(e.monthly.length, 1);
  assert.equal(await orderLedgerNet(order.id), 0);

  // payout: below minimum / above balance / ok
  assert.equal((await api.post("/provider/payouts", w.provider.token, { amount: 10, methodId: m.id })).status, 400);
  assert.equal((await api.post("/provider/payouts", w.provider.token, { amount: 90.01, methodId: m.id })).status, 409);
  const po = await api.post("/provider/payouts", w.provider.token, { amount: 60, methodId: m.id });
  assert.equal(po.status, 201, po.text);
  assert.equal(po.json.data.status, "REQUESTED");
  assert.equal(po.json.data.method.masked, "•••• 0123");
  e = await earnings(w);
  assert.deepEqual([e.balance.available, e.balance.reserved], [30, 60]);

  const pid = po.json.data.id;
  assert.equal((await api.post(`/admin/payouts/${pid}/mark-paid`, admin.token, { reference: "BANK-REF-1" })).status, 409, "must be approved first");
  assert.equal((await api.post(`/admin/payouts/${pid}/approve`, admin.token, { note: "ok" })).status, 200);
  const paidOut = await api.post(`/admin/payouts/${pid}/mark-paid`, admin.token, { reference: "BANK-REF-1" });
  assert.equal(paidOut.status, 200, paidOut.text);
  assert.equal(paidOut.json.data.status, "PAID");
  assert.equal(paidOut.json.data.reference, "BANK-REF-1");
  assert.equal(paidOut.json.data.providerBalance.available, 30);
  e = await earnings(w);
  assert.deepEqual([e.balance.available, e.balance.reserved, e.lifetime.paidOut], [30, 0, 60]);
  assert.equal((await api.post(`/admin/payouts/${pid}/mark-paid`, admin.token, { reference: "again" })).status, 409, "cannot be paid twice");
  await assertBalanced("pay → complete → payout");

  // provider transactions come from the ledger
  const tx = await api.get("/provider/transactions?limit=50", w.provider.token);
  assert.equal(tx.status, 200, tx.text);
  assert.deepEqual(tx.json.data.map((t: any) => t.type).sort(), ["earning", "payout", "release", "release"]);
  assert.equal(tx.json.data.reduce((s: number, t: any) => s + (t.bucket === "available" ? t.amount : 0), 0), 30);
  assert.equal((await api.get("/provider/transactions?kind=PAYOUT", w.provider.token)).json.data.length, 1);

  // the audit trail names every admin decision
  const logs = await api.get(`/admin/audit-logs?search=${(await (await db()).payout.findUniqueOrThrow({ where: { id: pid } })).number}`, admin.token);
  assert.equal(logs.status, 200);
  const actions = logs.json.data.map((l: any) => l.action);
  assert.ok(actions.includes("payout.approve") && actions.includes("payout.mark_paid"), actions.join());
});

test("ledger stays balanced across pay → complete → refund → payout, per order and globally", { skip }, async () => {
  const w = await makeWorld();
  const order = await dbOrder(w);
  const payment = await pay(w, order.id);
  await assertBalanced("pay");
  await complete(w, order.id);
  await assertBalanced("complete");

  // refund requests: validation
  const url = `/orders/${order.id}/refund-request`;
  assert.equal((await api.post(url, w.customer.token, { reason: "x" })).status, 400);
  assert.equal((await api.post(url, w.customer.token, { reason: "<p>ok reason</p>", amount: 105.01 })).status, 400, "over the refundable amount");
  assert.equal((await api.post(url, w.customer.token, { reason: "<p>ok reason</p>", amount: 0 })).status, 400);
  assert.equal((await api.post(url, w.customer.token, { reason: "<p>ok reason</p>", amount: 1.234 })).status, 400);
  assert.equal((await api.post(url, w.customer.token, { reason: "<p>ok reason</p>", extra: 1 })).status, 400);
  const other = await createAccount("CUSTOMER");
  assert.equal((await api.post(url, other.token, { reason: "<p>not mine</p>" })).status, 404);
  assert.equal((await api.post(url, w.provider.token, { reason: "<p>not a customer</p>" })).status, 403);
  assert.equal((await api.post(url, undefined, { reason: "<p>anon</p>" })).status, 401);

  const r1 = await api.post(url, w.customer.token, { reason: "<p>Half the job <script>alert(1)</script>was missing</p>", amount: 21 });
  assert.equal(r1.status, 201, r1.text);
  assert.ok(!r1.json.data.reason.includes("<script"), "reason is sanitized on write");
  assert.equal(r1.json.data.status, "REQUESTED");
  assert.equal((await api.post(url, w.customer.token, { reason: "<p>second one</p>", amount: 5 })).status, 409, "one open request at a time");

  // finance may approve; the support role may not even look
  const support = await createAdmin("support");
  assert.equal((await api.get("/admin/refunds", support.token)).status, 403);
  assert.equal((await api.post(`/admin/refunds/${r1.json.data.id}/approve`, support.token, {})).status, 403);
  const finance = await createAdmin("finance");
  const approved = await api.post(`/admin/refunds/${r1.json.data.id}/approve`, finance.token, { note: "agreed" });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.json.data.status, "PROCESSED");
  assert.match(approved.json.data.gatewayRef, /^SBXRF-/);
  assert.equal((await api.post(`/admin/refunds/${r1.json.data.id}/approve`, finance.token, {})).status, 409, "decided already");

  let p = await paymentOf(payment.id);
  assert.deepEqual([p.status, Number(p.refundedAmount)], ["PARTIALLY_REFUNDED", 21]);
  assert.equal((await orderOf(order.id)).paymentStatus, "PARTIALLY_REFUNDED");
  // 21/105 of the 90 earning (18) is taken back from the provider
  let e = await earnings(w);
  assert.deepEqual([e.balance.available, e.lifetime.earned, e.lifetime.commission], [72, 72, 8]);
  await assertBalanced("partial refund");
  assert.equal(await orderLedgerNet(order.id), 0);

  // reject path
  const r2 = await api.post(url, w.customer.token, { reason: "<p>want more</p>", amount: 10 });
  assert.equal(r2.status, 201, r2.text);
  assert.equal((await api.post(`/admin/refunds/${r2.json.data.id}/reject`, finance.token, {})).status, 400, "a reason is required");
  const rej = await api.post(`/admin/refunds/${r2.json.data.id}/reject`, finance.token, { note: "Not eligible" });
  assert.equal(rej.status, 200, rej.text);
  assert.equal(rej.json.data.status, "REJECTED");
  assert.equal((await paymentOf(payment.id)).status, "PARTIALLY_REFUNDED");

  // the rest in one go; asking for more than what is left fails
  assert.equal((await api.post(url, w.customer.token, { reason: "<p>everything</p>", amount: 84.01 })).status, 400);
  const r3 = await api.post(url, w.customer.token, { reason: "<p>everything else</p>" });
  assert.equal(r3.status, 201, r3.text);
  assert.equal(r3.json.data.amount, 84);

  // a payout requested BEFORE the full refund is booked: the refund wipes the balance, mark-paid must refuse
  const m = await method(w);
  const po = await api.post("/provider/payouts", w.provider.token, { amount: 60, methodId: m.id });
  assert.equal(po.status, 201, po.text);
  assert.equal((await api.post(`/admin/payouts/${po.json.data.id}/approve`, admin.token, {})).status, 200);
  assert.equal((await api.post(`/admin/refunds/${r3.json.data.id}/approve`, finance.token, {})).status, 200);
  p = await paymentOf(payment.id);
  assert.deepEqual([p.status, Number(p.refundedAmount)], ["REFUNDED", 105]);
  assert.equal((await orderOf(order.id)).paymentStatus, "REFUNDED");
  e = await earnings(w);
  assert.deepEqual([e.balance.ledger, e.lifetime.earned], [0, 0]);
  assert.equal((await api.post(`/admin/payouts/${po.json.data.id}/mark-paid`, admin.token, { reference: "TOO-LATE" })).status, 409);
  assert.equal((await api.post(`/admin/payouts/${po.json.data.id}/reject`, admin.token, { note: "Balance was refunded" })).status, 200);
  assert.equal((await api.post(url, w.customer.token, { reason: "<p>nothing left</p>" })).status, 409, "fully refunded");
  assert.equal(await orderLedgerNet(order.id), 0);
  await assertBalanced("full refund");

  // a refunded order cannot be paid again
  assert.equal((await checkout(w, order.id)).status, 409);

  // customer-side refund history
  const mine = await api.get("/me/refunds", w.customer.token);
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.json.data.map((r: any) => r.status).sort(), ["PROCESSED", "PROCESSED", "REJECTED"]);
  const mp = await api.get(`/me/payments/${payment.id}`, w.customer.token);
  assert.equal(mp.json.data.refunds.length, 3);
  assert.equal(mp.json.data.refundable, 0);
});

test("refunds need a paid order; refunds before completion reverse the pending earning", { skip }, async () => {
  const w = await makeWorld();
  const unpaid = await dbOrder(w);
  assert.equal((await api.post(`/orders/${unpaid.id}/refund-request`, w.customer.token, { reason: "<p>never paid</p>" })).status, 409);

  const order = await dbOrder(w);
  await pay(w, order.id);
  const r = await api.post(`/orders/${order.id}/refund-request`, w.customer.token, { reason: "<p>changed my mind</p>", amount: 52.5 });
  assert.equal((await api.post(`/admin/refunds/${r.json.data.id}/approve`, admin.token, {})).status, 200);
  let e = await earnings(w);
  assert.equal(e.balance.pending, 45, "half of the 90 pending earning is reversed");
  await complete(w, order.id);
  e = await earnings(w);
  assert.deepEqual([e.balance.pending, e.balance.available], [0, 45], "only what is left is released");
  assert.equal(await orderLedgerNet(order.id), 0);
  await assertBalanced("refund before completion");
});

test("cancelling a paid order queues a refund request; unpaid attempts are closed", { skip }, async () => {
  const w = await makeWorld();
  const paidOrder = await dbOrder(w);
  const payment = await pay(w, paidOrder.id);
  const cancel = await api.post(`/orders/${paidOrder.id}/cancel`, w.customer.token, { reason: "Plans changed" });
  assert.equal(cancel.status, 200, cancel.text);
  const refunds = await (await db()).refund.findMany({ where: { paymentId: payment.id } });
  assert.equal(refunds.length, 1);
  assert.deepEqual([refunds[0]!.status, refunds[0]!.requestedByRole, Number(refunds[0]!.amount)], ["REQUESTED", "SYSTEM", 105]);
  assert.equal((await api.post(`/admin/refunds/${refunds[0]!.id}/approve`, admin.token, {})).status, 200);
  assert.equal((await orderOf(paidOrder.id)).paymentStatus, "REFUNDED");
  await assertBalanced("cancel + refund");

  const open = await dbOrder(w);
  const c = await checkout(w, open.id, "CARD");
  assert.equal((await api.post(`/orders/${open.id}/cancel`, w.customer.token, { reason: "Never mind" })).status, 200);
  assert.equal((await paymentOf(c.json.data.payment.id)).status, "FAILED");
  assert.equal((await orderOf(open.id)).paymentStatus, "FAILED");
  assert.equal((await checkout(w, open.id)).status, 409, "a cancelled order cannot be paid");
});

/* ------------------------------------------------ cash ------------------------------------------------ */
test("cash on service: collected on completion, the commission is taken off the provider's balance", { skip }, async () => {
  const w = await makeWorld();
  const order = await dbOrder(w);
  const c = await checkout(w, order.id, "CASH");
  assert.equal(c.status, 201, c.text);
  assert.equal(c.json.data.next, "cash_on_service");
  assert.equal(c.json.data.session, null);
  assert.equal(c.json.data.payment.status, "PENDING");
  assert.equal((await sandbox(w, c.json.data.payment.id)).status, 409, "no gateway for cash");
  assert.equal((await api.get(`/payments/${c.json.data.payment.id}/receipt`, w.customer.token)).status, 409, "no receipt before it is paid");

  let e = await earnings(w);
  assert.deepEqual([e.balance.available, e.balance.pending], [0, 0]);
  await complete(w, order.id);
  const p = await paymentOf(c.json.data.payment.id);
  assert.equal(p.status, "PAID");
  assert.ok(p.receiptNo);
  assert.equal((await orderOf(order.id)).paymentStatus, "PAID");
  e = await earnings(w);
  // owes commission 10 + platform fee 5 + tax 0
  assert.deepEqual([e.balance.ledger, e.balance.owed, e.balance.available, e.lifetime.earned], [-15, 15, 0, 90]);
  assert.equal(await orderLedgerNet(order.id), 0);

  // an online order afterwards is netted against that debt
  const online = await dbOrder(w);
  await pay(w, online.id);
  await complete(w, online.id);
  e = await earnings(w);
  assert.deepEqual([e.balance.ledger, e.balance.available, e.balance.owed], [75, 75, 0]);

  // refund of a cash order: the platform hands its share back to the provider
  const rr = await api.post(`/orders/${order.id}/refund-request`, w.customer.token, { reason: "<p>cash back please</p>" });
  assert.equal(rr.status, 201, rr.text);
  const ok = await api.post(`/admin/refunds/${rr.json.data.id}/approve`, admin.token, {});
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.data.gatewayRef, null);
  e = await earnings(w);
  assert.equal(e.balance.ledger, 90);
  assert.equal(await orderLedgerNet(order.id), 0);
  await assertBalanced("cash flow");
});

/* ---------------------------------------------- checkout rules ---------------------------------------------- */
test("checkout: ownership, order state, methods, validation and double checkout", { skip }, async () => {
  const w = await makeWorld();
  const order = await dbOrder(w);

  assert.equal((await api.post("/payments/checkout", undefined, { orderId: order.id, method: "CARD" })).status, 401);
  assert.equal((await api.post("/payments/checkout", w.provider.token, { orderId: order.id, method: "CARD" })).status, 403);
  const other = await createAccount("CUSTOMER");
  assert.equal((await checkout(w, order.id, "CARD", other as never)).status, 404);
  assert.equal((await api.post("/payments/checkout", w.customer.token, { orderId: randomUUID(), method: "CARD" })).status, 404);
  for (const bad of [{ orderId: "nope", method: "CARD" }, { orderId: order.id, method: "PAYPAL" }, { orderId: order.id }, { orderId: order.id, method: "CARD", amount: 1 }]) {
    assert.equal((await api.post("/payments/checkout", w.customer.token, bad)).status, 400, JSON.stringify(bad));
  }

  // PENDING orders wait for the provider unless the platform auto-accepts
  const pending = await dbOrder(w, { status: "PENDING" });
  assert.equal((await checkout(w, pending.id)).status, 409);
  await applyPlatform({ booking: { ...PLATFORM.booking, requireProviderAccept: false } });
  assert.equal((await checkout(w, pending.id)).status, 201);
  await applyPlatform();
  for (const status of ["CANCELLED", "NO_SHOW"]) assert.equal((await checkout(w, (await dbOrder(w, { status })).id)).status, 409, status);
  assert.equal((await checkout(w, (await dbOrder(w, { amount: 0, platformFee: 0, total: 0 })).id)).status, 409, "nothing to pay");

  // a disabled method is refused (platform level)
  await applyPlatform({ payments: { card: true, bkash: true, nagad: true, cash: false } });
  assert.equal((await checkout(w, order.id, "CASH")).status, 400);
  await applyPlatform();

  // double checkout: parallel attempts end up with ONE payment row
  const results = await Promise.all([checkout(w, order.id, "CARD"), checkout(w, order.id, "BKASH"), checkout(w, order.id, "CARD")]);
  for (const r of results) assert.ok([201, 409].includes(r.status), r.text);
  assert.ok(results.some((r) => r.status === 201));
  const rows = await (await db()).payment.findMany({ where: { orderId: order.id } });
  assert.equal(rows.length, 1);
  // coming back reuses the unfinished payment (and may switch the method)
  const again = await checkout(w, order.id, "NAGAD");
  assert.equal(again.status, 201);
  assert.equal(again.json.data.payment.id, rows[0]!.id);
  assert.equal(again.json.data.payment.method, "NAGAD");

  // once paid there is nothing left to pay
  assert.equal((await sandbox(w, rows[0]!.id)).status, 200);
  assert.equal((await checkout(w, order.id, "CARD")).status, 409);
  assert.equal((await sandbox(w, rows[0]!.id)).status, 409, "already paid");
});

test("sandbox outcomes: card ending 0000 fails, 1111 stays pending, others succeed; a failed attempt can be retried", { skip }, async () => {
  const w = await makeWorld();
  const order = await dbOrder(w);
  const first = (await checkout(w, order.id)).json.data.payment.id;

  const failed = await sandbox(w, first, "4000 0000 0000 0000");
  assert.equal(failed.json.data.outcome, "failed");
  assert.equal(failed.json.data.payment.status, "FAILED");
  assert.equal(failed.json.data.payment.failureReason, "The card was declined");
  assert.equal((await orderOf(order.id)).paymentStatus, "FAILED");
  assert.equal((await sandbox(w, first, "4242424242424242")).status, 409, "a failed payment is closed; start a new checkout");

  const retry = await checkout(w, order.id);
  assert.equal(retry.status, 201);
  const second = retry.json.data.payment.id;
  assert.notEqual(second, first);
  const pending = await sandbox(w, second, "4111 1111 1111 1111");
  assert.equal(pending.json.data.outcome, "pending");
  assert.equal(pending.json.data.payment.status, "PENDING");
  assert.equal(pending.json.data.result.outcome, "ignored");
  assert.equal((await sandbox(w, second, "4242424242424242")).json.data.payment.status, "PAID");
  assert.equal((await orderOf(order.id)).paymentStatus, "PAID");

  // wallets always succeed; invalid card characters are rejected
  const w2 = await makeWorld();
  const o2 = await dbOrder(w2);
  const bk = await checkout(w2, o2.id, "BKASH");
  assert.equal((await sandbox(w2, bk.json.data.payment.id, "abc")).status, 400);
  assert.equal((await sandbox(w2, bk.json.data.payment.id)).json.data.payment.status, "PAID");
  assert.equal((await sandbox(w2, bk.json.data.payment.id, undefined, w.customer)).status, 404, "someone else's payment");
});

test("the sandbox helper is switched off in production", { skip }, async () => {
  const w = await makeWorld();
  const c = await checkout(w, (await dbOrder(w)).id);
  const mutable = env as { nodeEnv: string };
  const previous = mutable.nodeEnv;
  mutable.nodeEnv = "production";
  try { assert.equal((await sandbox(w, c.json.data.payment.id)).status, 404); } finally { mutable.nodeEnv = previous; }
  assert.equal((await sandbox(w, c.json.data.payment.id)).status, 200);
});

/* --------------------------------------------------- webhook --------------------------------------------------- */
test("webhook: signature, replay window, idempotency, out-of-order and unknown payments", { skip }, async () => {
  const w = await makeWorld();
  const order = await dbOrder(w);
  const payment = (await checkout(w, order.id)).json.data.payment;
  const ledgerRows = async () => (await db()).ledgerEntry.count({ where: { paymentId: payment.id } });
  const LINES = 3; // gateway, revenue, provider (zero-value tax lines are not posted)

  // not signed / wrongly signed / stale / empty
  const ok = evt(payment.id, "payment.succeeded", { id: "evt_fixed_" + uniq() });
  assert.equal((await webhook(ok, null)).status, 401);
  assert.equal((await webhook(ok, "t=1,v1=" + "0".repeat(64))).status, 401);
  assert.equal((await webhook(ok, signPayload("another-secret", ok))).status, 401);
  assert.equal((await webhook(ok, signPayload(env.payments.webhookSecret, ok, Math.floor(Date.now() / 1000) - 3600))).status, 401, "stale timestamp");
  assert.equal((await webhook(ok, signPayload(env.payments.webhookSecret, ok + " "))).status, 401, "body changed after signing");
  assert.equal((await postWebhook("", signPayload(env.payments.webhookSecret, ""))).status, 400);
  assert.equal((await paymentOf(payment.id)).status, "PENDING", "nothing was applied");
  assert.equal(await ledgerRows(), 0);

  // signed but not a notification we understand
  const junk = JSON.stringify({ hello: "world" });
  assert.equal((await webhook(junk)).status, 400);
  assert.equal((await postWebhook("not json")).status, 400);

  // valid: the signature covers the exact bytes (odd whitespace included)
  const spaced = ok.replace(",", " ,\n ");
  const first = await webhook(spaced);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.data.outcome, "processed");
  assert.equal((await paymentOf(payment.id)).status, "PAID");
  assert.equal(await ledgerRows(), LINES);

  // duplicate / replay of the same event id → 200 and processed once
  const replay = await webhook(spaced);
  assert.equal(replay.status, 200);
  assert.equal(replay.json.data.outcome, "duplicate");
  const sameIdNewBody = await webhook(evt(payment.id, "payment.succeeded", { id: JSON.parse(ok).id }));
  assert.equal(sameIdNewBody.json.data.outcome, "duplicate");
  assert.equal(await ledgerRows(), LINES);
  assert.equal(await (await db()).paymentEvent.count({ where: { paymentId: payment.id } }), 1);

  // a different event id for a payment that is already paid is recorded but not applied twice
  const second = await webhook(evt(payment.id, "payment.succeeded"));
  assert.equal(second.json.data.outcome, "ignored");
  assert.equal(await ledgerRows(), LINES);

  // out of order: a failure that arrives after the success must not undo it
  const late = await webhook(evt(payment.id, "payment.failed", { created: new Date(Date.now() - 60_000).toISOString() }));
  assert.equal(late.status, 200);
  assert.equal(late.json.data.outcome, "ignored");
  assert.equal((await paymentOf(payment.id)).status, "PAID");
  assert.equal((await orderOf(order.id)).paymentStatus, "PAID");

  // out of order the other way: failure first, then a late success for the same payment
  const w2 = await makeWorld();
  const p2 = (await checkout(w2, (await dbOrder(w2)).id)).json.data.payment;
  assert.equal((await webhook(evt(p2.id, "payment.failed", { data: { failureReason: "Timeout" } }))).json.data.outcome, "processed");
  assert.equal((await paymentOf(p2.id)).status, "FAILED");
  const older = await webhook(evt(p2.id, "payment.failed", { created: new Date(Date.now() - 120_000).toISOString() }));
  assert.equal(older.json.data.outcome, "ignored", "older than an event already applied");
  assert.equal((await webhook(evt(p2.id, "payment.succeeded"))).json.data.outcome, "processed");
  assert.equal((await paymentOf(p2.id)).status, "PAID");
  assert.equal((await orderOf((await paymentOf(p2.id)).orderId)).paymentStatus, "PAID");

  // an event that overtakes our own commit: 202, not recorded, applied when redelivered
  const ghost = randomUUID();
  const early = evt(ghost, "payment.succeeded", { id: "evt_ghost_" + uniq() });
  const deferred = await webhook(early);
  assert.equal(deferred.status, 202);
  assert.equal(deferred.json.data.outcome, "deferred");
  assert.equal(await (await db()).paymentEvent.count({ where: { eventId: JSON.parse(early).id } }), 0);

  // webhooks to a cash payment are not applicable
  const w3 = await makeWorld();
  const cash = (await checkout(w3, (await dbOrder(w3)).id, "CASH")).json.data.payment;
  assert.equal((await webhook(evt(cash.id, "payment.succeeded"))).json.data.outcome, "ignored");
  assert.equal((await paymentOf(cash.id)).status, "PENDING");

  await assertBalanced("webhook scenarios");
});

test("webhook keeps working in maintenance mode while customer writes are blocked", { skip }, async () => {
  const w = await makeWorld();
  const order = await dbOrder(w);
  const payment = (await checkout(w, order.id)).json.data.payment;
  await applyPlatform({ maintenance: { enabled: true, message: "Back soon" } });
  try {
    assert.equal((await checkout(w, (await dbOrder(w)).id)).status, 503);
    const r = await webhook(evt(payment.id, "payment.succeeded"));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await paymentOf(payment.id)).status, "PAID");
    assert.equal((await api.get("/me/payments", w.customer.token)).status, 200, "reads keep working");
  } finally { await applyPlatform(); }
});

/* ------------------------------------------- gateway failures ------------------------------------------- */
class FailingGateway extends SandboxGateway {
  failSession = false; failRefund = false;
  constructor() { super({ secret: env.payments.webhookSecret, toleranceSeconds: env.payments.webhookToleranceSeconds, appUrl: env.appUrl }); }
  override async createSession(...a: Parameters<SandboxGateway["createSession"]>) { if (this.failSession) throw new Error("gateway down"); return super.createSession(...a); }
  override async refund(...a: Parameters<SandboxGateway["refund"]>) { if (this.failRefund) throw new Error("gateway refused the refund"); return super.refund(...a); }
}

/** a gateway that (like SSLCOMMERZ / Stripe) reports what it was paid */
class AmountReportingGateway extends SandboxGateway {
  reported: { amount?: number; currency?: string; channel?: string } = {};
  constructor() { super({ secret: env.payments.webhookSecret, toleranceSeconds: env.payments.webhookToleranceSeconds, appUrl: env.appUrl }); }
  override parseEvent(raw: Buffer) { const e = super.parseEvent(raw); return { ...e, ...this.reported }; }
}

test("a payment event whose amount or currency does not match is ignored — nothing is booked until the right amount arrives", { skip }, async () => {
  const gw = new AmountReportingGateway();
  const previous = setGateway(gw);
  try {
    const w = await makeWorld();
    const order = await dbOrder(w);
    const c = await checkout(w, order.id);
    assert.equal(c.status, 201, c.text);
    const paymentId = c.json.data.payment.id as string;
    const total = Number(order.total);

    const send = async () => { const { rawBody, signature } = gw.buildSignedEvent({ paymentId, outcome: "success" }); return webhook(rawBody.toString("utf8"), signature); };
    gw.reported = { amount: total - 1, currency: "USD" };
    const short = await send();
    assert.equal(short.status, 200);
    assert.equal(short.json.data.outcome, "ignored");
    assert.match(short.json.data.note, /does not match/);
    assert.equal((await paymentOf(paymentId)).status, "PENDING");
    assert.equal((await orderOf(order.id)).paymentStatus, "PENDING");

    gw.reported = { amount: total, currency: "EUR" }; // right amount, wrong currency
    assert.equal((await send()).json.data.outcome, "ignored");
    assert.equal((await paymentOf(paymentId)).status, "PENDING");

    gw.reported = { amount: total, currency: "USD", channel: "bKash" }; // exactly what we asked for
    assert.equal((await send()).json.data.outcome, "processed");
    assert.equal((await paymentOf(paymentId)).status, "PAID");
    // how the customer actually paid is kept and shown on the payment, the order and the receipt
    assert.equal((await paymentOf(paymentId)).channel, "bKash");
    assert.equal((await orderOf(order.id)).paymentChannel, "bKash");
    const mine = await api.get(`/me/payments/${paymentId}`, w.customer.token);
    assert.equal(mine.json.data.channel, "bKash");
    assert.match((await api.get(`/payments/${paymentId}/receipt`, w.customer.token)).text, /bKash/);
  } finally { setGateway(previous); }
});

/** a minimal gateway: its notifications are our own JSON events, and every call is recorded so the test can see WHO was asked */
class RecordingGateway implements PaymentGateway {
  readonly calls: string[] = [];
  constructor(readonly name: string) {}
  async createSession(i: Parameters<PaymentGateway["createSession"]>[0]) { this.calls.push("session"); return { sessionId: `${this.name}_${i.paymentId}`, checkoutUrl: `https://${this.name}.test/pay`, expiresAt: new Date(Date.now() + 600_000) }; }
  verifyWebhook() {}
  parseEvent(raw: Buffer) { const j = JSON.parse(raw.toString("utf8")); return { id: j.id, type: j.type, occurredAt: new Date(), paymentId: j.paymentId, gatewayRef: j.gatewayRef }; }
  async refund() { this.calls.push("refund"); return { ref: `${this.name}-refund` }; }
}

test("two gateways side by side: the customer picks one, each payment stays with its gateway (webhooks, refunds)", { skip }, async () => {
  const stripe = new RecordingGateway("stripe");
  const ssl = new RecordingGateway("sslcommerz");
  const restore = setGateways([stripe, ssl]); // stripe is the default
  try {
    const w = await makeWorld();
    const order = await dbOrder(w);
    const checkoutVia = (gateway?: string) => api.post("/payments/checkout", w.customer.token, { orderId: order.id, method: "CARD", ...(gateway ? { gateway } : {}) });

    // default → the first gateway; a bad / disabled choice is refused without creating anything
    const first = await checkoutVia();
    assert.equal(first.status, 201, first.text);
    assert.equal(first.json.data.session.provider, "stripe");
    assert.equal((await checkoutVia("sandbox")).status, 400);
    assert.equal((await api.post("/payments/checkout", w.customer.token, { orderId: order.id, method: "CARD", gateway: "paypal" })).status, 400);

    // the customer changes their mind: the SAME open attempt moves to the other gateway
    const second = await checkoutVia("sslcommerz");
    assert.equal(second.status, 201, second.text);
    assert.equal(second.json.data.session.provider, "sslcommerz");
    assert.equal(second.json.data.payment.id, first.json.data.payment.id);
    const paymentId = second.json.data.payment.id as string;
    assert.equal((await paymentOf(paymentId)).gateway, "sslcommerz");

    // a notification that reaches the WRONG gateway's endpoint is ignored (default endpoint = stripe)
    const succeeded = (id: string) => JSON.stringify({ id, type: "payment.succeeded", paymentId, gatewayRef: `BANK-${uniq()}${uniq()}` });
    const wrong = await webhook(succeeded(`evt_${randomUUID()}`), null);
    assert.equal(wrong.json.data.outcome, "ignored");
    assert.equal((await paymentOf(paymentId)).status, "PENDING");
    // …and the right endpoint books it
    const ipn = await fetch(`${server.url}/api/v1/payments/sslcommerz/ipn`, { method: "POST", headers: { "Content-Type": "application/json" }, body: succeeded(`evt_${randomUUID()}`) });
    assert.equal(ipn.status, 200, await ipn.clone().text());
    assert.equal((await paymentOf(paymentId)).status, "PAID");

    // the refund goes to the gateway that took the money
    await complete(w, order.id);
    const r = await api.post(`/orders/${order.id}/refund-request`, w.customer.token, { reason: "<p>please refund</p>", amount: 10 });
    assert.equal(r.status, 201, r.text);
    const ok = await api.post(`/admin/refunds/${r.json.data.id}/approve`, admin.token, { note: "ok" });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual([ssl.calls.includes("refund"), stripe.calls.includes("refund")], [true, false]);
    await assertBalanced("two-gateway payment + refund");
  } finally { restore(); }
});

test("gateway failure at checkout closes the attempt; failure at refund is compensated and retryable", { skip }, async () => {
  const gw = new FailingGateway();
  const previous = setGateway(gw);
  try {
    const w = await makeWorld();
    const order = await dbOrder(w);

    gw.failSession = true;
    const down = await checkout(w, order.id);
    assert.equal(down.status, 502, down.text);
    const failedRows = await (await db()).payment.findMany({ where: { orderId: order.id } });
    assert.deepEqual(failedRows.map((p) => p.status), ["FAILED"]);
    assert.equal((await orderOf(order.id)).paymentStatus, "FAILED");
    gw.failSession = false;
    const payment = await pay(w, order.id);
    assert.equal((await orderOf(order.id)).paymentStatus, "PAID");
    await complete(w, order.id);

    const r = await api.post(`/orders/${order.id}/refund-request`, w.customer.token, { reason: "<p>please refund</p>", amount: 30 });
    gw.failRefund = true;
    const before = await (await db()).ledgerEntry.count({ where: { paymentId: payment.id } });
    const attempt = await api.post(`/admin/refunds/${r.json.data.id}/approve`, admin.token, { note: "try" });
    assert.equal(attempt.status, 502, attempt.text);
    const row = await (await db()).refund.findUniqueOrThrow({ where: { id: r.json.data.id } });
    assert.equal(row.status, "REQUESTED", "the approval was undone");
    assert.match(row.failureReason ?? "", /refused/);
    assert.equal(await (await db()).ledgerEntry.count({ where: { paymentId: payment.id } }), before, "nothing was booked");
    const p = await paymentOf(payment.id);
    assert.deepEqual([p.status, Number(p.refundedAmount)], ["PAID", 0]);
    assert.equal((await orderOf(order.id)).paymentStatus, "PAID");
    const logs = await api.get(`/admin/audit-logs?search=${row.number}`, admin.token);
    assert.ok(logs.json.data.some((l: any) => l.action === "refund.approve_failed"));

    gw.failRefund = false;
    const retry = await api.post(`/admin/refunds/${r.json.data.id}/approve`, admin.token, { note: "again" });
    assert.equal(retry.status, 200, retry.text);
    assert.equal(retry.json.data.status, "PROCESSED");
    assert.equal(retry.json.data.failureReason, null);
    assert.equal((await paymentOf(payment.id)).status, "PARTIALLY_REFUNDED");
    assert.equal(await orderLedgerNet(order.id), 0);
    await assertBalanced("gateway failure compensation");
  } finally { setGateway(previous); }
  assert.ok(getGateway() instanceof SandboxGateway);
});

/* ------------------------------------------------ commissions ------------------------------------------------ */
test("commission precedence: provider+category ▶ provider ▶ category rule ▶ category rate ▶ default; windows and active flag", { skip }, async () => {
  const prisma = await db();
  const cat = await prisma.category.create({ data: { name: `Cat ${uniq()}`, slug: `cat-${uniq()}`, commissionRate: 15 } });
  const bare = await prisma.category.create({ data: { name: `Cat ${uniq()}`, slug: `cat-${uniq()}` } });
  const w = await makeWorld({ categoryId: cat.id });
  const pid = w.provider.account.id;

  assert.deepEqual(await resolveCommission(cat.id, pid), { rate: 15, source: "category", ruleId: null });
  assert.deepEqual(await resolveCommission(bare.id, pid), { rate: 10, source: "default", ruleId: null });
  assert.equal(await getCommissionRate(cat.id), 15, "the old one-argument form still works");
  assert.equal(await getCommissionRate(null), 10);

  const rule = async (body: Record<string, unknown>) => { const r = await api.post("/admin/commissions", admin.token, body); assert.equal(r.status, 201, r.text); return r.json.data; };
  const catRule = await rule({ categoryId: cat.id, rate: 12, reason: "Campaign" });
  assert.equal((await resolveCommission(cat.id, pid)).rate, 12);
  assert.equal((await resolveCommission(cat.id, pid)).source, "category_rule");
  const provRule = await rule({ providerId: pid, rate: 8, reason: "Top partner" });
  assert.equal((await resolveCommission(cat.id, pid)).rate, 8);
  assert.equal((await resolveCommission(bare.id, pid)).rate, 8, "a provider rule applies to every category");
  const both = await rule({ providerId: pid, categoryId: cat.id, rate: 5 });
  assert.deepEqual([(await resolveCommission(cat.id, pid)).rate, (await resolveCommission(cat.id, pid)).source], [5, "provider_category_rule"]);
  assert.equal((await resolveCommission(bare.id, pid)).rate, 8);
  assert.equal((await resolveCommission(cat.id, randomUUID())).rate, 12, "other providers only get the category rule");

  // the snapshot at payment time uses the winner and is not recomputed later
  const order = await dbOrder(w);
  const payment = await pay(w, order.id);
  assert.equal(Number((await paymentOf(payment.id)).commissionRate), 5);
  assert.equal(Number((await orderOf(order.id)).commissionAmount), 5);
  assert.equal(Number((await orderOf(order.id)).providerEarning), 95);
  assert.equal((await api.patch(`/admin/commissions/${both.id}`, admin.token, { active: false })).status, 200);
  assert.equal(Number((await orderOf(order.id)).commissionRate), 5);
  assert.equal((await resolveCommission(cat.id, pid)).rate, 8, "inactive rules are ignored");

  // time windows
  assert.equal((await api.patch(`/admin/commissions/${provRule.id}`, admin.token, { startsAt: new Date(Date.now() + 86_400_000).toISOString() })).status, 200);
  assert.equal((await resolveCommission(cat.id, pid)).rate, 12, "not started yet");
  assert.equal((await resolveCommission(cat.id, pid, new Date(Date.now() + 2 * 86_400_000))).rate, 8, "in the future it applies");
  assert.equal((await api.patch(`/admin/commissions/${provRule.id}`, admin.token, { startsAt: null, endsAt: new Date(Date.now() - 1000).toISOString() })).status, 200);
  assert.equal((await resolveCommission(cat.id, pid)).rate, 12, "expired");

  // overlapping active rules for the same scope are refused
  assert.equal((await api.post("/admin/commissions", admin.token, { categoryId: cat.id, rate: 9 })).status, 409);
  assert.equal((await api.patch(`/admin/commissions/${both.id}`, admin.token, { active: true })).status, 200, "the other scope has no clash");
  await rule({ categoryId: bare.id, rate: 7, startsAt: "2030-01-01T00:00:00Z", endsAt: "2030-02-01T00:00:00Z" });
  await rule({ categoryId: bare.id, rate: 6, startsAt: "2030-02-01T00:00:00Z", endsAt: "2030-03-01T00:00:00Z" });
  assert.equal((await api.post("/admin/commissions", admin.token, { categoryId: bare.id, rate: 4, startsAt: "2030-01-15T00:00:00Z" })).status, 409);

  // list, validation, audit
  const list = await api.get(`/admin/commissions?categoryId=${cat.id}`, admin.token);
  assert.equal(list.status, 200);
  assert.ok(list.json.data.length >= 2 && list.json.meta.defaultRate === 10);
  assert.deepEqual(Object.keys(list.json.data[0]).sort(), ["active", "category", "createdAt", "endsAt", "id", "provider", "rate", "reason", "scope", "startsAt", "updatedAt"]);
  for (const bad of [{ rate: 10 }, { categoryId: cat.id, rate: 51 }, { categoryId: cat.id, rate: -1 }, { categoryId: cat.id, rate: 5.555 }, { categoryId: "x", rate: 5 }, { categoryId: cat.id, rate: 5, startsAt: "2030-01-02T00:00:00Z", endsAt: "2030-01-01T00:00:00Z" }, { categoryId: cat.id, rate: 5, extra: 1 }]) {
    assert.equal((await api.post("/admin/commissions", admin.token, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await api.post("/admin/commissions", admin.token, { categoryId: randomUUID(), rate: 5 })).status, 404);
  assert.equal((await api.patch(`/admin/commissions/${catRule.id}`, admin.token, {})).status, 400);
  assert.equal((await api.patch(`/admin/commissions/${randomUUID()}`, admin.token, { rate: 5 })).status, 404);

  const finance = await createAdmin("finance");
  assert.equal((await api.del(`/admin/commissions/${catRule.id}`, finance.token)).status, 403, "finance has no delete permission");
  assert.equal((await api.post("/admin/commissions", (await createAdmin("support")).token, { categoryId: cat.id, rate: 5 })).status, 403);
  assert.equal((await api.del(`/admin/commissions/${catRule.id}`, admin.token)).status, 200);
  assert.equal((await api.del(`/admin/commissions/${catRule.id}`, admin.token)).status, 404);
  for (const action of ["commission.create", "commission.update", "commission.delete"]) {
    const logs = await api.get(`/admin/audit-logs?action=${action}&limit=50`, admin.token);
    assert.ok(logs.json.data.some((l: any) => l.actorName === admin.account.name && l.entityType === "CommissionRule"), action);
  }

  // the report reads the ledger
  const report = await api.get("/admin/commissions/report", admin.token);
  assert.equal(report.status, 200, report.text);
  assert.ok(report.json.data.totals.revenue >= 10);
  assert.ok(report.json.data.byCategory.some((c: any) => c.name === cat.name));
  assert.ok(report.json.data.byProvider.length <= 20, "only the top providers are listed");
  assert.ok(report.json.data.monthly.length >= 1);
  assert.equal((await api.get("/admin/commissions/report?from=2030-02-01&to=2030-01-01", admin.token)).status, 400);
  assert.equal((await api.get("/admin/commissions/report?from=2031-01-01&to=2031-01-02", admin.token)).json.data.totals.revenue, 0);
});

/* ------------------------------------------------- payouts ------------------------------------------------- */
test("payouts: parallel requests cannot over-withdraw; open requests reserve the balance; schedule & minimum", { skip }, async () => {
  const { w } = await fundedWorld(); // 90 withdrawable
  const m = await method(w);

  const [a, b] = await Promise.all([
    api.post("/provider/payouts", w.provider.token, { amount: 60, methodId: m.id }),
    api.post("/provider/payouts", w.provider.token, { amount: 60, methodId: m.id }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409], `${a.text} / ${b.text}`);
  const open = await (await db()).payout.findMany({ where: { providerId: w.provider.account.id } });
  assert.equal(open.length, 1);

  // weekly schedule: a second request in the same period is refused even with balance left
  const second = await api.post("/provider/payouts", w.provider.token, { amount: 50, methodId: m.id });
  assert.equal(second.status, 409);
  assert.match(second.json.message, /weekly/);

  // rejecting releases the reservation and the period
  const first = [a, b].find((r) => r.status === 201)!;
  assert.equal((await api.post(`/admin/payouts/${first.json.data.id}/reject`, admin.token, {})).status, 400, "reason required");
  assert.equal((await api.post(`/admin/payouts/${first.json.data.id}/reject`, admin.token, { note: "Please resubmit" })).status, 200);
  assert.equal((await earnings(w)).balance.available, 90);
  const retry = await api.post("/provider/payouts", w.provider.token, { amount: 90, methodId: m.id });
  assert.equal(retry.status, 201, retry.text);
  assert.equal((await api.post(`/admin/payouts/${retry.json.data.id}/approve`, admin.token, {})).status, 200);
  assert.equal((await api.post(`/admin/payouts/${retry.json.data.id}/reject`, admin.token, { note: "changed our mind" })).status, 200, "an approved payout can still be rejected");
  assert.equal((await api.post(`/admin/payouts/${retry.json.data.id}/approve`, admin.token, {})).status, 409);

  // a request from an earlier period still reserves money
  const f = await fundedWorld();
  const fm = await method(f.w);
  await (await db()).payout.create({ data: { providerId: f.w.provider.account.id, amount: 40, currency: "USD", methodId: fm.id, methodType: "BANK", methodLabel: "City Bank", methodLast4: "0123", requestedAt: new Date(Date.now() - 20 * 86_400_000) } });
  const tooMuch = await api.post("/provider/payouts", f.w.provider.token, { amount: 60, methodId: fm.id });
  assert.equal(tooMuch.status, 409);
  assert.match(tooMuch.json.message, /50\.00/);
  assert.equal((await api.post("/provider/payouts", f.w.provider.token, { amount: 50, methodId: fm.id })).status, 201);

  // validation + IDOR
  const g = await fundedWorld();
  const gm = await method(g.w);
  for (const bad of [{ amount: -5, methodId: gm.id }, { amount: "60", methodId: gm.id }, { amount: 60 }, { amount: 60, methodId: "x" }, { amount: 60.123, methodId: gm.id }, { amount: 60, methodId: gm.id, extra: 1 }]) {
    assert.equal((await api.post("/provider/payouts", g.w.provider.token, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await api.post("/provider/payouts", g.w.provider.token, { amount: 60, methodId: m.id })).status, 400, "another provider's method");
  assert.equal((await api.post("/provider/payouts", g.w.customer.token, { amount: 60, methodId: gm.id })).status, 403);
  assert.equal((await api.post("/provider/payouts", undefined, { amount: 60, methodId: gm.id })).status, 401);
  const mine = await api.get("/provider/payouts", g.w.provider.token);
  assert.equal(mine.json.data.length, 0, "providers only see their own payouts");
  const hers = await api.get("/provider/payouts?status=REJECTED", w.provider.token);
  assert.deepEqual(hers.json.data.map((p: any) => p.status), ["REJECTED", "REJECTED"]);
  assert.equal(hers.json.meta.counts.REJECTED, 2);

  // admin list / detail / filters / RBAC
  const list = await api.get(`/admin/payouts?providerId=${w.provider.account.id}&sort=oldest`, admin.token);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.meta.total, 2);
  assert.equal(list.json.data[0].provider.id, w.provider.account.id);
  assert.equal((await api.get("/admin/payouts?status=NOPE", admin.token)).status, 400);
  assert.equal((await api.get("/admin/payouts", (await createAdmin("moderator")).token)).status, 403);
  assert.equal((await api.get("/admin/payouts", w.provider.token)).status, 403);
  assert.equal((await api.get(`/admin/payouts/${randomUUID()}`, admin.token)).status, 404);
  await assertBalanced("payout scenarios");
});

test("a provider whose balance is lower than the minimum payout cannot withdraw", { skip }, async () => {
  const w = await makeWorld({ price: 20 }); // earns 18
  const order = await dbOrder(w);
  await pay(w, order.id);
  await complete(w, order.id);
  const m = await method(w);
  const r = await api.post("/provider/payouts", w.provider.token, { amount: 18, methodId: m.id });
  assert.equal(r.status, 400);
  assert.match(r.json.message, /minimum payout is 50\.00/);
});

/* --------------------------------------------- payout methods --------------------------------------------- */
test("payout methods are encrypted at rest and only ever returned masked", { skip }, async () => {
  const w = await makeWorld();
  const created = await method(w, { accountNumber: "9876 5432 1098 7654", accountName: "Secret Holder" });
  assert.deepEqual(Object.keys(created).sort(), ["createdAt", "id", "isDefault", "label", "last4", "masked", "type"]);
  assert.equal(created.masked, "•••• 7654");
  assert.equal(created.isDefault, true, "the first method becomes the default");

  const row = await (await db()).payoutMethod.findUniqueOrThrow({ where: { id: created.id } });
  for (const secret of ["9876", "5432", "Secret Holder", "City Bank", "Gulshan"]) assert.ok(!row.details.includes(secret), `${secret} must not be stored in plaintext`);
  assert.deepEqual(decryptDetails(row.details, w.provider.account.id), { accountName: "Secret Holder", accountNumber: "9876543210987654", bankName: "City Bank", branch: "Gulshan" });
  assert.throws(() => decryptDetails(row.details, "someone-else"), "bound to the owner");
  assert.ok(!JSON.stringify((await api.get("/provider/payout-methods", w.provider.token)).json).includes("9876543210987654"));

  const bk = await method(w, { type: "BKASH", label: "bKash", accountNumber: "01712345678", bankName: undefined, branch: undefined, isDefault: true });
  assert.equal(bk.isDefault, true);
  const listed = (await api.get("/provider/payout-methods", w.provider.token)).json.data;
  assert.deepEqual(listed.map((x: any) => [x.label, x.isDefault]), [["bKash", true], ["City Bank", false]]);

  // update details (re-encrypted) and label
  const up = await api.patch(`/provider/payout-methods/${bk.id}`, w.provider.token, { accountNumber: "01987654321", label: "bKash business" });
  assert.equal(up.status, 200, up.text);
  assert.deepEqual([up.json.data.last4, up.json.data.label], ["4321", "bKash business"]);
  const after = await (await db()).payoutMethod.findUniqueOrThrow({ where: { id: bk.id } });
  assert.notEqual(after.details, (await (await db()).payoutMethod.findUniqueOrThrow({ where: { id: created.id } })).details);
  assert.equal(decryptDetails<{ accountNumber: string }>(after.details, w.provider.account.id).accountNumber, "01987654321");

  // validation
  const post = (b: Record<string, unknown>) => api.post("/provider/payout-methods", w.provider.token, { type: "BANK", label: "X Bank", accountName: "Holder", accountNumber: "1234567890", bankName: "X", ...b });
  assert.equal((await post({ bankName: undefined })).status, 400, "bank name required for banks");
  assert.equal((await post({ accountNumber: "12" })).status, 400);
  assert.equal((await post({ type: "NAGAD", accountNumber: "12345678" })).status, 400, "wallets need a mobile number");
  assert.equal((await post({ type: "CRYPTO" })).status, 400);
  assert.equal((await post({ extra: 1 })).status, 400);
  assert.equal((await api.patch(`/provider/payout-methods/${bk.id}`, w.provider.token, {})).status, 400);
  assert.equal((await api.patch(`/provider/payout-methods/${bk.id}`, w.provider.token, { accountNumber: "123" })).status, 400);

  // other providers cannot touch it (IDOR → 404), customers are refused
  const intruder = await makeWorld();
  assert.equal((await api.patch(`/provider/payout-methods/${bk.id}`, intruder.provider.token, { label: "mine now" })).status, 404);
  assert.equal((await api.del(`/provider/payout-methods/${bk.id}`, intruder.provider.token)).status, 404);
  assert.equal((await api.get("/provider/payout-methods", intruder.customer.token)).status, 403);
  assert.equal((await api.get("/provider/payout-methods", intruder.provider.token)).json.data.length, 0);

  // delete: refused while a payout is open, soft-deleted afterwards, the default moves on
  const { w: f } = await fundedWorld();
  const fm = await method(f);
  const po = await api.post("/provider/payouts", f.provider.token, { amount: 60, methodId: fm.id });
  assert.equal((await api.del(`/provider/payout-methods/${fm.id}`, f.provider.token)).status, 409);
  await api.post(`/admin/payouts/${po.json.data.id}/reject`, admin.token, { note: "Not now" });
  assert.equal((await api.del(`/provider/payout-methods/${fm.id}`, f.provider.token)).status, 200);
  assert.equal((await api.del(`/provider/payout-methods/${fm.id}`, f.provider.token)).status, 404);
  assert.equal((await (await db()).payoutMethod.findUniqueOrThrow({ where: { id: fm.id } })).deletedAt !== null, true);
  assert.equal((await api.get("/provider/payouts", f.provider.token)).json.data[0].method.last4, "0123", "history keeps the snapshot");
  const second = await method(f, { label: "Second", accountNumber: "5555666677" });
  assert.equal(second.isDefault, true);
  const third = await method(f, { label: "Third", accountNumber: "7777888899" });
  assert.equal((await api.del(`/provider/payout-methods/${second.id}`, f.provider.token)).status, 200);
  assert.equal((await api.get("/provider/payout-methods", f.provider.token)).json.data.find((x: any) => x.id === third.id).isDefault, true);
});

/* ---------------------------------------- customer reads, receipts, IDOR ---------------------------------------- */
test("customers see only their own payments; receipts are HTML or JSON for the owner and finance only", { skip }, async () => {
  const w = await makeWorld();
  await (await db()).account.update({ where: { id: w.customer.account.id }, data: { name: 'Eve <script>alert(1)</script> & "Co"' } });
  const order = await dbOrder(w);
  const payment = await pay(w, order.id);
  const stranger = await createAccount("CUSTOMER");

  const mine = await api.get("/me/payments?limit=100", w.customer.token);
  assert.equal(mine.status, 200, mine.text);
  assert.equal(mine.json.data.length, 1);
  assert.deepEqual(Object.keys(mine.json.data[0]).sort(), ["amount", "channel", "createdAt", "currency", "failedAt", "failureReason", "gateway", "gatewayRef", "id", "method", "number", "order", "paidAt", "provider", "receiptNo", "refundable", "refundedAmount", "service", "status"]);
  assert.ok(!("breakdown" in mine.json.data[0]), "customers never see commission figures");
  assert.equal(mine.json.meta.counts.PAID, 1);
  assert.equal((await api.get("/me/payments", stranger.token)).json.data.length, 0);
  assert.equal((await api.get(`/me/payments/${payment.id}`, stranger.token)).status, 404);
  assert.equal((await api.get(`/me/payments/${payment.id}`, w.provider.token)).status, 403);
  assert.equal((await api.get("/me/payments")).status, 401);
  assert.equal((await api.get("/me/payments?status=BOGUS", w.customer.token)).status, 400);
  assert.equal((await api.get("/me/payments?sort=sideways", w.customer.token)).status, 400);
  assert.equal((await api.get("/me/payments?from=2026-12-31&to=2026-01-01", w.customer.token)).status, 400);
  assert.equal((await api.get(`/me/payments?search=${payment.number}&method=CARD&status=PAID`, w.customer.token)).json.data.length, 1);
  assert.equal((await api.get("/me/payments?method=CASH", w.customer.token)).json.data.length, 0);

  // receipt
  const html = await fetch(`${server.url}/api/v1/payments/${payment.id}/receipt`, { headers: { Authorization: `Bearer ${w.customer.token}` } });
  assert.equal(html.status, 200);
  assert.match(html.headers.get("content-type") ?? "", /text\/html/);
  const text = await html.text();
  assert.ok(text.includes(payment.number) && text.includes("RCT-"));
  assert.ok(!text.includes("<script>alert(1)</script>"), "dynamic values are escaped");
  assert.ok(text.includes("&lt;script&gt;"));
  const json = await api.get(`/payments/${payment.id}/receipt?format=json`, w.customer.token);
  assert.equal(json.status, 200);
  assert.deepEqual(json.json.data.lines, { service: 100, platformFee: 5, tax: 0, travelFee: 0, total: 105 });
  assert.equal((await api.get(`/payments/${payment.id}/receipt?format=pdf`, w.customer.token)).status, 400);
  assert.equal((await api.get(`/payments/${payment.id}/receipt`, stranger.token)).status, 404);
  assert.equal((await api.get(`/payments/${payment.id}/receipt`, w.provider.token)).status, 403);
  assert.equal((await api.get(`/payments/${payment.id}/receipt`)).status, 401);
  assert.equal((await api.get(`/payments/${payment.id}/receipt`, (await createAdmin("finance")).token)).status, 200);
  assert.equal((await api.get(`/payments/${payment.id}/receipt`, (await createAdmin("support")).token)).status, 403);
  assert.equal((await api.get(`/payments/${randomUUID()}/receipt`, w.customer.token)).status, 404);
  assert.equal((await api.get(`/payments/not-a-uuid/receipt`, w.customer.token)).status, 400);

  // providers see money only through earnings/transactions, never other providers'
  const other = await makeWorld();
  assert.equal((await earnings(other)).lifetime.orders, 0);
  assert.equal((await api.get("/provider/transactions", other.provider.token)).json.data.length, 0);
  assert.equal((await api.get("/provider/earnings", w.customer.token)).status, 403);
  assert.equal((await api.get("/provider/transactions?kind=NOPE", w.provider.token)).status, 400);
  assert.equal((await api.get("/provider/transactions?bucket=pending", w.provider.token)).status, 200);
});

/* -------------------------------------------------- admin lists -------------------------------------------------- */
test("admin payments: filters, status counts, detail, RBAC and the CSV export injection guard", { skip }, async () => {
  const w = await makeWorld();
  await (await db()).account.update({ where: { id: w.customer.account.id }, data: { name: "=HYPERLINK(\"http://evil\")" } });
  const o1 = await dbOrder(w);
  const paid = await pay(w, o1.id);
  const o2 = await dbOrder(w);
  const c2 = await checkout(w, o2.id, "BKASH");
  await sandbox(w, c2.json.data.payment.id, undefined);
  const o3 = await dbOrder(w);
  const failed = (await checkout(w, o3.id)).json.data.payment;
  await sandbox(w, failed.id, "4000000000000000");

  const finance = await createAdmin("finance");
  const list = await api.get(`/admin/payments?customerId=${w.customer.account.id}&limit=50`, finance.token);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.meta.total, 3);
  assert.deepEqual([list.json.meta.counts.PAID, list.json.meta.counts.FAILED, list.json.meta.counts.PENDING], [2, 1, 0]);
  assert.equal(list.json.meta.totals.collected, 210);
  assert.ok(list.json.data[0].breakdown !== undefined && list.json.data[0].customer.email && "gatewayFee" in list.json.data[0]);
  assert.equal((await api.get(`/admin/payments?customerId=${w.customer.account.id}&status=PAID&method=BKASH`, finance.token)).json.data.length, 1);
  assert.equal((await api.get(`/admin/payments?search=${paid.number}`, finance.token)).json.data[0].id, paid.id);
  assert.equal((await api.get(`/admin/payments?search=${w.provider.account.name}`, finance.token)).json.meta.total, 3);
  assert.equal((await api.get(`/admin/payments?providerId=${w.provider.account.id}&sort=amount_asc&limit=1&page=2`, finance.token)).json.meta.totalPages, 3);
  assert.equal((await api.get("/admin/payments?status=PAID,FAILED&limit=1", finance.token)).status, 200);
  assert.equal((await api.get("/admin/payments?providerId=oops", finance.token)).status, 400);
  assert.equal((await api.get("/admin/payments?limit=1000", finance.token)).json.meta.limit, 100);
  assert.equal((await api.get(`/admin/payments/${randomUUID()}`, finance.token)).status, 404);
  assert.equal((await api.get(`/admin/payments/${failed.id}`, finance.token)).json.data.status, "FAILED");

  // RBAC
  assert.equal((await api.get("/admin/payments")).status, 401);
  assert.equal((await api.get("/admin/payments", w.customer.token)).status, 403);
  assert.equal((await api.get("/admin/payments", w.provider.token)).status, 403);
  assert.equal((await api.get("/admin/payments", (await createAdmin("support")).token)).status, 403);
  assert.equal((await api.get("/admin/payments/export", (await createAdmin("moderator")).token)).status, 403);
  assert.equal((await api.get("/admin/ledger", (await createAdmin("support")).token)).status, 403);
  assert.equal((await api.get("/admin/ledger/integrity", (await createAdmin("support")).token)).status, 403);

  // CSV
  const res = await fetch(`${server.url}/api/v1/admin/payments/export?customerId=${w.customer.account.id}`, { headers: { Authorization: `Bearer ${finance.token}` } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/csv/);
  assert.match(res.headers.get("content-disposition") ?? "", /payments\.csv/);
  const csv = await res.text();
  const lines = csv.split("\n");
  assert.equal(lines[0]!.split(",")[0], "payment");
  assert.equal(lines.length, 4);
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil"")"`), "formula-looking values are neutralised");
  assert.ok(!/(^|,)=HYPERLINK/.test(csv));
});

test("admin refunds and ledger endpoints: filters, detail, read-only", { skip }, async () => {
  const w = await makeWorld();
  const order = await dbOrder(w);
  const payment = await pay(w, order.id);
  const r = await api.post(`/orders/${order.id}/refund-request`, w.customer.token, { reason: "<p>Refund <b>please</b></p>", amount: 10 });
  const finance = await createAdmin("finance");

  const list = await api.get(`/admin/refunds?customerId=${w.customer.account.id}&status=REQUESTED`, finance.token);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.data.length, 1);
  const item = list.json.data[0];
  assert.deepEqual([item.originalAmount, item.amount, item.requestedBy.role, item.order.number.startsWith("ORD-"), item.payment.number], [105, 10, "CUSTOMER", true, payment.number]);
  assert.ok(item.reason.includes("<b>please</b>"), "rich text is kept (sanitized) for the editor");
  assert.equal(list.json.meta.counts.REQUESTED, 1);
  assert.equal((await api.get("/admin/refunds?status=WAT", finance.token)).status, 400);
  assert.equal((await api.get(`/admin/refunds/${r.json.data.id}`, finance.token)).json.data.number, r.json.data.number);
  assert.equal((await api.get(`/admin/refunds/${randomUUID()}`, finance.token)).status, 404);
  assert.equal((await api.post(`/admin/refunds/${randomUUID()}/approve`, finance.token, {})).status, 404);
  assert.equal((await api.post(`/admin/refunds/${r.json.data.id}/approve`, w.customer.token, {})).status, 403);
  assert.equal((await api.post(`/admin/refunds/not-a-uuid/approve`, finance.token, {})).status, 400);
  assert.equal((await api.post(`/admin/refunds/${r.json.data.id}/approve`, finance.token, { note: "n".repeat(1001) })).status, 400);
  assert.equal((await api.post(`/admin/refunds/${r.json.data.id}/approve`, finance.token, { note: "ok", extra: true })).status, 400);

  // ledger: filters and read-only
  const l = await api.get(`/admin/ledger?paymentId=${payment.id}&sort=oldest`, finance.token);
  assert.equal(l.status, 200, l.text);
  assert.equal(l.json.data.length, 3);
  assert.deepEqual(l.json.data.map((e: any) => e.account).sort(), ["GATEWAY_CLEARING", "PLATFORM_REVENUE", "PROVIDER_PENDING"]);
  assert.equal(new Set(l.json.data.map((e: any) => e.transactionId)).size, 1);
  assert.equal((await api.get(`/admin/ledger?paymentId=${payment.id}&account=PROVIDER_PENDING&kind=PAYMENT&direction=CREDIT`, finance.token)).json.data[0].amount, 90);
  assert.equal((await api.get(`/admin/ledger?transactionId=${l.json.data[0].transactionId}`, finance.token)).json.meta.total, 3);
  assert.equal((await api.get("/admin/ledger?account=BANK", finance.token)).status, 400);
  assert.equal((await api.post("/admin/ledger", finance.token, {})).status, 404, "no write endpoint");
  assert.equal((await api.patch(`/admin/ledger/${l.json.data[0].id}`, finance.token, {})).status, 404);
  assert.equal((await api.del(`/admin/ledger/${l.json.data[0].id}`, finance.token)).status, 404);
  const integ = await integrity();
  assert.ok(integ.accounts.length >= 4);
  assert.equal(Math.round(integ.accounts.reduce((s, a) => s + a.balance, 0) * 100) + 0, 0, "all account balances net to zero");
});

test("the database refuses an unbalanced or edited ledger", { skip }, async () => {
  const prisma = await db();
  const tx = randomUUID();
  await assert.rejects(prisma.ledgerEntry.create({ data: { transactionId: tx, kind: "PAYMENT", account: "GATEWAY_CLEARING", direction: "DEBIT", amount: 10, currency: "USD" } }), /unbalanced/);
  await assert.rejects(prisma.ledgerEntry.createMany({ data: [{ transactionId: tx, kind: "PAYMENT", account: "GATEWAY_CLEARING", direction: "DEBIT", amount: 10, currency: "USD" }, { transactionId: tx, kind: "PAYMENT", account: "PLATFORM_REVENUE", direction: "CREDIT", amount: 9.99, currency: "USD" }] }), /unbalanced/);
  await assert.rejects(prisma.ledgerEntry.createMany({ data: [{ transactionId: randomUUID(), kind: "PAYMENT", account: "GATEWAY_CLEARING", direction: "DEBIT", amount: 0, currency: "USD" }, { transactionId: randomUUID(), kind: "PAYMENT", account: "PLATFORM_REVENUE", direction: "CREDIT", amount: 0, currency: "USD" }] }));
  const { postTransaction, debit, credit } = await import("../src/modules/payments/ledger.js");
  await assert.rejects(prisma.$transaction((t) => postTransaction(t, { kind: "PAYMENT", currency: "USD", lines: [debit("GATEWAY_CLEARING", 100), credit("PLATFORM_REVENUE", 99)] })), /unbalanced/);
  const good = randomUUID();
  await prisma.ledgerEntry.createMany({ data: [{ transactionId: good, kind: "PAYMENT", account: "GATEWAY_CLEARING", direction: "DEBIT", amount: 1, currency: "USD" }, { transactionId: good, kind: "PAYMENT", account: "PLATFORM_REVENUE", direction: "CREDIT", amount: 1, currency: "USD" }] });
  await assert.rejects(prisma.ledgerEntry.updateMany({ where: { transactionId: good }, data: { amount: 5 } }), /append-only/);
  await assert.rejects(prisma.ledgerEntry.deleteMany({ where: { transactionId: good } }), /append-only/);
  await assertBalanced("direct ledger tests");
});
