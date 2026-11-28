import type { IncomingHttpHeaders } from "node:http";
import { createHash } from "node:crypto";
import AppError from "../../../errors/AppError.js";
import { logger } from "../../../utils/logger.js";
import type { GatewayEvent, GatewayRefundInput, GatewaySession, GatewaySessionInput, PaymentGateway } from "./gateway.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOSTS = { sandbox: "https://sandbox.sslcommerz.com", live: "https://securepay.sslcommerz.com" } as const;
const PAID = ["VALID", "VALIDATED"];

export interface SslcommerzConfig {
  storeId: string; storePassword: string; live: boolean;
  /** the website (customer-facing) — only used to build links */
  appUrl: string;
  /** where the browser and SSLCOMMERZ reach THIS API (localhost works for the browser; the IPN needs a public https URL) */
  apiPublicUrl: string;
  /** base URL SSLCOMMERZ's servers call for the IPN (must be public https; defaults to apiPublicUrl) */
  ipnPublicUrl?: string;
}

type Fields = Record<string, string>;

const MOBILE: Record<string, string> = { BKASH: "bKash", NAGAD: "Nagad", ROCKET: "Rocket", UPAY: "Upay", OKWALLET: "OK Wallet", MCASH: "mCash", TAP: "Tap" };
const CARDS: Record<string, string> = { VISA: "Visa", MASTER: "Mastercard", MASTERCARD: "Mastercard", AMEX: "Amex", DINERS: "Diners", UNIONPAY: "UnionPay", NEXUS: "DBBL Nexus", DBBL: "DBBL" };
/** What the customer actually used, from the validation answer (`card_type` is "BKASH-BKash", "VISA-Dutch Bangla", …). Display only. */
export const channelLabel = (v: Record<string, any>): string | undefined => {
  const type = String(v.card_type ?? "").trim();
  const brand = String(v.card_brand ?? "").trim().toUpperCase();
  const category = String(v.card_category ?? "").trim().toUpperCase();
  const issuer = String(v.card_issuer ?? "").trim();
  const head = type.split("-")[0]!.trim().toUpperCase();
  let label: string | undefined;
  if (/QR/.test(type.toUpperCase()) || /QR/.test(brand)) label = "Bangla QR";
  else if (MOBILE[head]) label = MOBILE[head];
  else if (brand === "MOBILEBANKING" || category === "MOBILE") label = issuer || head || "Mobile banking";
  else if (brand === "INTERNETBANKING" || category === "INTERNETBANKING") label = issuer ? `${issuer} (internet banking)` : "Internet banking";
  else {
    const name = CARDS[brand] ?? CARDS[head] ?? (brand ? brand.charAt(0) + brand.slice(1).toLowerCase() : undefined);
    const last4 = String(v.card_no ?? "").match(/(\d{4})$/)?.[1];
    label = name ? `${name} card${last4 ? ` ••••${last4}` : ""}` : issuer || type || undefined;
  }
  return label ? label.slice(0, 60) : undefined;
};

/**
 * SSLCOMMERZ hosted checkout (cards, bKash, Nagad, Rocket, Bangla QR … on SSLCOMMERZ's own page).
 *
 * Trust model: nothing posted to us is believed. The IPN and the browser return only carry a `val_id`; we ask SSLCOMMERZ's
 * Order Validation API (with our store credentials) whether that transaction is really paid, and for how much, before
 * anything is booked. (The docs do not document how `verify_sign` is built, so we do not rely on it.)
 * Failures / cancellations are never applied from an unauthenticated post: the attempt simply stays PENDING and the customer can retry.
 */
export class SslcommerzGateway implements PaymentGateway {
  readonly name = "sslcommerz";
  private readonly base: string;
  constructor(private readonly cfg: SslcommerzConfig, private readonly http: typeof fetch = fetch) {
    this.base = cfg.live ? HOSTS.live : HOSTS.sandbox;
  }

  private get auth() { return { store_id: this.cfg.storeId, store_passwd: this.cfg.storePassword }; }

  private async getJson(path: string, params: Fields): Promise<Record<string, any>> {
    const url = `${this.base}${path}?${new URLSearchParams({ ...params, ...this.auth, format: "json" })}`;
    const res = await this.http(url, { signal: AbortSignal.timeout(20_000) });
    const text = await res.text();
    try { return JSON.parse(text) as Record<string, any>; } catch { throw new Error(`SSLCOMMERZ answered with an unreadable response (HTTP ${res.status})`); }
  }

  async createSession(input: GatewaySessionInput): Promise<GatewaySession> {
    const returnUrl = (outcome: string) => `${this.cfg.apiPublicUrl}/api/v1/payments/sslcommerz/return?outcome=${outcome}`;
    const ipnBase = this.cfg.ipnPublicUrl ?? this.cfg.apiPublicUrl;
    const publicIpn = /^https:\/\//.test(ipnBase) && !/\/\/(localhost|127\.|0\.0\.0\.0)/.test(ipnBase);
    const body = new URLSearchParams({
      ...this.auth,
      total_amount: input.amount.toFixed(2),
      currency: input.currency.toUpperCase(),
      tran_id: `${input.paymentNumber}-${Date.now().toString(36)}`, // unique per attempt (≤ 30 chars)
      success_url: returnUrl("success"), fail_url: returnUrl("fail"), cancel_url: returnUrl("cancel"),
      ...(publicIpn ? { ipn_url: `${ipnBase}/api/v1/payments/sslcommerz/ipn` } : {}),
      product_name: `Order ${input.orderNumber}`, product_category: "Service", product_profile: "non-physical-goods", shipping_method: "NO",
      cus_name: input.customer.name.slice(0, 50), cus_email: input.customer.email.slice(0, 50), cus_phone: (input.customer.phone || "01700000000").slice(0, 20),
      cus_add1: "Dhaka", cus_city: "Dhaka", cus_postcode: "1200", cus_country: "Bangladesh",
      value_a: input.paymentId, value_b: input.orderId, value_c: input.orderNumber,
    });
    const res = await this.http(`${this.base}/gwprocess/v4/api.php`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(20_000) });
    const json = (await res.json().catch(() => null)) as Record<string, any> | null;
    if (!json || json.status !== "SUCCESS" || !json.GatewayPageURL) throw new Error(`SSLCOMMERZ refused the session: ${json?.failedreason ?? `HTTP ${res.status}`}`);
    return { sessionId: String(json.sessionkey ?? ""), checkoutUrl: String(json.GatewayPageURL), expiresAt: new Date(Date.now() + 30 * 60_000) };
  }

  /** Nothing to verify here: authenticity comes from the server-to-server validation in `parseEvent`. */
  verifyWebhook(_rawBody: Buffer, _headers: IncomingHttpHeaders): void {}

  /** The fields SSLCOMMERZ posted (IPN or browser return): form-encoded, or JSON. */
  readFields(rawBody: Buffer | undefined): Fields {
    const text = rawBody?.toString("utf8") ?? "";
    if (!text) return {};
    if (text.trimStart().startsWith("{")) {
      try { return Object.fromEntries(Object.entries(JSON.parse(text) as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")])); } catch { return {}; }
    }
    return Object.fromEntries(new URLSearchParams(text));
  }

  /** Where to send the customer's browser afterwards (never trusts the ids beyond their shape). */
  readReturn(rawBody: Buffer | undefined): { paymentId?: string; orderId?: string } {
    const f = this.readFields(rawBody);
    return { ...(UUID.test(f.value_a ?? "") ? { paymentId: f.value_a } : {}), ...(UUID.test(f.value_b ?? "") ? { orderId: f.value_b } : {}) };
  }

  async parseEvent(rawBody: Buffer): Promise<GatewayEvent | null> {
    const f = this.readFields(rawBody);
    if (!f.val_id) return null; // failed / cancelled / expired notifications carry nothing we can verify → ignored (the attempt stays PENDING)
    if (!f.status || !PAID.includes(f.status.toUpperCase())) return null;
    return this.validate(f.val_id);
  }

  /** Order Validation API → the event SSLCOMMERZ's own records support (or null when the transaction is not paid). */
  private async validate(valId: string): Promise<GatewayEvent | null> {
    const v = await this.getJson("/validator/api/validationserverAPI.php", { val_id: valId });
    if (!PAID.includes(String(v.status ?? "").toUpperCase())) return null;
    const paymentId = String(v.value_a ?? "");
    if (!UUID.test(paymentId)) return null; // not one of ours
    // the amount we were paid, in the currency we asked for (SSLCOMMERZ converts non-BDT currencies and reports both)
    const currency = String(v.currency_type ?? v.currency ?? "").toUpperCase();
    const amount = Number(v.currency_amount ?? v.amount);
    return {
      id: `ssl_${valId}`, type: "payment.succeeded", occurredAt: new Date(), paymentId,
      gatewayRef: String(v.bank_tran_id ?? valId), ...(Number.isFinite(amount) ? { amount } : {}), ...(currency ? { currency } : {}),
      ...(channelLabel(v) ? { channel: channelLabel(v) } : {}),
    };
  }

  /** Pull-based twin of the IPN: find a paid transaction of this session, then validate it. */
  async lookup(sessionId: string): Promise<GatewayEvent | null> {
    if (!sessionId) return null;
    const q = await this.getJson("/validator/api/merchantTransIDvalidationAPI.php", { sessionkey: sessionId });
    // By sessionkey the API answers with ONE flat object ({status, val_id, …}); older docs describe a list under `element`. Accept both.
    const rows: Record<string, any>[] = Array.isArray(q.element) ? q.element : [q];
    const paid = rows.find((r) => PAID.includes(String(r.status ?? "").toUpperCase()) && r.val_id);
    if (!paid) {
      if (q.APIConnect && q.APIConnect !== "DONE") logger.warn("sslcommerz lookup not accepted", { apiConnect: String(q.APIConnect) });
      return null;
    }
    return this.validate(String(paid.val_id));
  }

  async refund(input: GatewayRefundInput): Promise<{ ref: string }> {
    // SSLCOMMERZ settles in BDT, so refunds are exact only when the order was charged in BDT
    if (input.currency.toUpperCase() !== "BDT") throw new Error("SSLCOMMERZ refunds are supported for BDT payments only");
    const r = await this.getJson("/validator/api/merchantTransIDvalidationAPI.php", {
      bank_tran_id: input.gatewayRef,
      refund_trans_id: `RF${createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 28)}`, // unique + stable → the same refund is never made twice
      refund_amount: input.amount.toFixed(2),
      refund_remarks: input.reason.slice(0, 250) || "Refund",
    });
    if (r.APIConnect !== "DONE") throw new Error(`SSLCOMMERZ refund refused: ${r.APIConnect ?? "no answer"}${r.errorReason ? ` (${r.errorReason})` : ""}`);
    const status = String(r.status ?? "").toLowerCase();
    if (status !== "success" && status !== "processing") throw new Error(`SSLCOMMERZ refund ${status || "failed"}${r.errorReason ? `: ${r.errorReason}` : ""}`);
    return { ref: String(r.refund_ref_id ?? r.trans_id ?? input.idempotencyKey) };
  }
}
