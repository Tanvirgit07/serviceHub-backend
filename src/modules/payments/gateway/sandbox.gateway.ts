import { createHash, randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { z } from "zod";
import AppError from "../../../errors/AppError.js";
import { SIGNATURE_HEADER, signPayload, verifySignature } from "../webhook.signature.js";
import type { GatewayEvent, GatewayRefundInput, GatewaySession, GatewaySessionInput, PaymentGateway } from "./gateway.js";

const eventSchema = z.object({
  id: z.string().min(1).max(100),
  type: z.enum(["payment.succeeded", "payment.failed", "payment.pending", "refund.succeeded"]),
  created: z.string().datetime({ offset: true }),
  data: z.object({
    paymentId: z.string().uuid(),
    gatewayRef: z.string().min(1).max(100).optional(),
    fee: z.number().min(0).optional(),
    failureReason: z.string().max(200).optional(),
  }),
});

export type SandboxOutcome = "success" | "failed" | "pending";
/** Mirrors the website's demo checkout: a card ending 0000 fails, 1111 stays pending, everything else succeeds. Wallets always succeed. */
export const sandboxOutcome = (method: "CARD" | "BKASH" | "NAGAD", cardNumber?: string): SandboxOutcome => {
  if (method !== "CARD") return "success";
  const digits = (cardNumber ?? "").replace(/\D/g, "");
  if (digits.endsWith("0000")) return "failed";
  if (digits.endsWith("1111")) return "pending";
  return "success";
};

/**
 * A complete fake gateway: hosted-checkout "page" = a URL on the website, notifications = HMAC-signed JSON bodies posted
 * to our own webhook, refunds always succeed (idempotently). It signs with the same secret it verifies with.
 */
export class SandboxGateway implements PaymentGateway {
  readonly name = "sandbox";
  constructor(private readonly cfg: { secret: string; toleranceSeconds: number; appUrl: string }) {}

  async createSession(input: GatewaySessionInput): Promise<GatewaySession> {
    const sessionId = `sbx_${input.paymentId}`;
    return { sessionId, checkoutUrl: `${this.cfg.appUrl}/checkout/sandbox?payment=${input.paymentId}&session=${sessionId}`, expiresAt: new Date(Date.now() + 30 * 60_000) };
  }

  verifyWebhook(rawBody: Buffer, headers: IncomingHttpHeaders): void {
    const header = headers[SIGNATURE_HEADER];
    verifySignature(this.cfg.secret, rawBody, Array.isArray(header) ? header[0] : header, this.cfg.toleranceSeconds);
  }

  parseEvent(rawBody: Buffer): GatewayEvent {
    let json: unknown;
    try { json = JSON.parse(rawBody.toString("utf8")); } catch { throw new AppError("Webhook body is not valid JSON", 400); }
    const parsed = eventSchema.safeParse(json);
    if (!parsed.success) throw new AppError("Unrecognised webhook event", 400);
    const { id, type, created, data } = parsed.data;
    return { id, type, occurredAt: new Date(created), paymentId: data.paymentId, gatewayRef: data.gatewayRef, fee: data.fee, failureReason: data.failureReason };
  }

  async refund(input: GatewayRefundInput): Promise<{ ref: string }> {
    return { ref: `SBXRF-${createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 16).toUpperCase()}` };
  }

  /** What the hosted page would have posted to us: a signed notification body for one outcome of one payment. */
  buildSignedEvent(o: { paymentId: string; outcome: SandboxOutcome }): { rawBody: Buffer; signature: string } {
    const type = o.outcome === "success" ? "payment.succeeded" : o.outcome === "failed" ? "payment.failed" : "payment.pending";
    const body = {
      id: `evt_${randomUUID()}`, type, created: new Date().toISOString(),
      data: { paymentId: o.paymentId, ...(o.outcome === "success" ? { gatewayRef: `SBX-${randomUUID().replace(/-/g, "").slice(0, 14).toUpperCase()}`, fee: 0 } : {}), ...(o.outcome === "failed" ? { failureReason: "The card was declined" } : {}) },
    };
    const rawBody = Buffer.from(JSON.stringify(body));
    return { rawBody, signature: signPayload(this.cfg.secret, rawBody) };
  }
}
