import { notifyPaymentEvent } from "./payment.notify.js";
import type { IncomingHttpHeaders } from "node:http";
import { Prisma } from "../../generated/prisma/client.js";
import type { PaymentMethod } from "../../generated/prisma/enums.js";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { logger } from "../../utils/logger.js";
import { loadBookingContext } from "../orders/order.shared.js";
import { getSetting } from "../platform/platform.service.js";
import { findGateway, getGateway, type GatewayEvent, type PaymentGateway } from "./gateway/gateway.js";
import { SandboxGateway, sandboxOutcome } from "./gateway/sandbox.gateway.js";
import { SIGNATURE_HEADER } from "./webhook.signature.js";
import { paymentInclude, toPaymentDto, toRefundDto } from "./payment.dto.js";
import { listPayments, type PaymentListQuery } from "./payment.list.js";
import { failPayment, lockOrder, recognizePayment, syncOrderPaymentStatus } from "./settle.js";
import { toCents } from "./money.js";
import { renderReceipt } from "./receipt.js";
import { assertCashAllowed } from "./cash.rules.js";
import { SslcommerzGateway } from "./gateway/sslcommerz.gateway.js";


const noun = (s: string) => s.toLowerCase().replace(/_/g, " ");

/* --------------------------------------------------- checkout --------------------------------------------------- */
export interface CheckoutResult { payment: ReturnType<typeof toPaymentDto>; next: "redirect" | "cash_on_service"; session: { id: string; provider: string; checkoutUrl: string; expiresAt: Date } | null }

/**
 * Which order states may be paid: CONFIRMED / IN_PROGRESS / COMPLETED always; PENDING only when the platform does not
 * require the provider to accept first (`booking.requireProviderAccept = false`). CANCELLED / NO_SHOW never.
 */
const assertPayable = async (order: { status: string; total: Prisma.Decimal }) => {
  if (order.status === "CANCELLED" || order.status === "NO_SHOW") throw new AppError(`An order that is ${noun(order.status)} cannot be paid`, 409);
  if (order.status === "PENDING" && (await getSetting("booking")).requireProviderAccept) throw new AppError("The provider has not accepted this booking yet. You can pay once it is confirmed.", 409);
  if (toCents(order.total) <= 0) throw new AppError("There is nothing to pay for this order", 409);
};

const checkout = async (customerId: string, input: { orderId: string; method: PaymentMethod; gateway?: string }): Promise<CheckoutResult> => {
  const order = await prisma.order.findFirst({ where: { id: input.orderId, customerId }, select: { id: true, number: true, status: true, total: true, providerId: true, customer: { select: { id: true, name: true, email: true, phone: true } } } });
  if (!order) throw new AppError("Order not found", 404);
  await assertPayable(order);

  if (input.method === "CASH") await assertCashAllowed(customerId, order.providerId, Number(order.total));
  const key = input.method.toLowerCase();
  const ctx = await loadBookingContext(order.providerId);
  const allowed = (ctx.platformPayments as Record<string, boolean>)[key] && (ctx.settings.payments as Record<string, boolean>)[key];
  if (!allowed) throw new AppError("This payment method is not accepted for this order", 400);
  const { currency } = await getSetting("general");
  const online = input.method !== "CASH";
  // which gateway serves an online payment: the customer's choice (when several are enabled) or the default one
  const gateway = getGateway(online ? input.gateway : undefined);

  const payment = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, order.id);
    const fresh = await tx.order.findUniqueOrThrow({ where: { id: order.id }, select: { status: true } });
    if (fresh.status !== order.status && (fresh.status === "CANCELLED" || fresh.status === "NO_SHOW")) throw new AppError(`An order that is ${noun(fresh.status)} cannot be paid`, 409);
    const existing = await tx.payment.findMany({ where: { orderId: order.id, status: { in: ["PENDING", "PAID", "PARTIALLY_REFUNDED", "REFUNDED"] } } });
    if (existing.some((p) => p.status !== "PENDING")) throw new AppError(existing.some((p) => p.status === "REFUNDED") ? "This order was paid and refunded already" : "This order is already paid", 409);

    const data = { method: input.method, gateway: online ? gateway.name : "cash", gatewaySessionId: null, channel: null, currency };
    const pending = existing[0];
    // an unfinished attempt is reused (the customer closed the gateway tab and came back, or switched method)
    if (pending) await tx.payment.update({ where: { id: pending.id }, data });
    const row = pending ?? await tx.payment.create({ data: { ...data, orderId: order.id, customerId, providerId: order.providerId, amount: order.total } });
    await syncOrderPaymentStatus(tx, order.id);
    return tx.payment.findUniqueOrThrow({ where: { id: row.id }, include: paymentInclude });
  }).catch((e: unknown) => {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new AppError("This order already has a payment in progress", 409);
    throw e;
  });

  if (!online) return { payment: toPaymentDto(payment), next: "cash_on_service", session: null };

  try {
    const session = await gateway.createSession({
      paymentId: payment.id, paymentNumber: payment.number, orderId: order.id, orderNumber: order.number, amount: Number(payment.amount), currency, method: input.method as Exclude<PaymentMethod, "CASH">, customer: order.customer,
    });
    const saved = await prisma.payment.update({ where: { id: payment.id }, data: { gatewaySessionId: session.sessionId }, include: paymentInclude });
    return { payment: toPaymentDto(saved), next: "redirect", session: { id: session.sessionId, provider: gateway.name, checkoutUrl: session.checkoutUrl, expiresAt: session.expiresAt } };
  } catch (e) {
    // compensation: the attempt never reached the gateway, so close it and let the customer try again
    logger.error("payment gateway session failed", { paymentId: payment.id, error: e instanceof Error ? e.message : "unknown" });
    await prisma.$transaction((tx) => failPayment(tx, payment.id, "The payment gateway could not start the payment"));
    throw new AppError("The payment gateway is unavailable right now. Please try again in a moment.", 502);
  }
};

/* ------------------------------------------------- customer reads ------------------------------------------------- */
const listMine = (customerId: string, q: PaymentListQuery) => listPayments({ customerId }, q, false);

/**
 * A webhook can be late or lost (tunnel down, redeploy…). When the customer looks at a still-PENDING online payment we ask
 * the gateway directly and apply the answer through the same path as a webhook. Never throws: the page just stays "verifying".
 */
const reconcile = async (customerId: string, id: string) => {
  try {
    const p = await prisma.payment.findFirst({ where: { id, customerId, status: "PENDING" }, select: { id: true, gateway: true, gatewaySessionId: true } });
    if (!p?.gatewaySessionId) return;
    const gateway = findGateway(p.gateway); // the gateway THIS payment was started with
    if (!gateway?.lookup) return;
    const event = await gateway.lookup(p.gatewaySessionId);
    if (!event) return;
    const result = await applyGatewayEvent(gateway.name, event, { source: "lookup", type: event.type, sessionId: p.gatewaySessionId });
    if (result.outcome === "processed") await notifyPaymentEvent(event.paymentId, event.type);
  } catch (e) {
    logger.warn("payment reconcile failed", { paymentId: id, error: e instanceof Error ? e.message : "unknown" });
  }
};

const getMine = async (customerId: string, id: string) => {
  await reconcile(customerId, id);
  const row = await prisma.payment.findFirst({ where: { id, customerId }, include: { ...paymentInclude, refunds: { orderBy: { createdAt: "desc" } } } });
  if (!row) throw new AppError("Payment not found", 404);
  return { ...toPaymentDto(row), refunds: row.refunds.map(toRefundDto) };
};

/** Owner or an administrator (the route already checked the Payments permission). Only paid payments have a receipt. */
const receipt = async (actor: { id: string; role: string }, id: string) => {
  const row = await prisma.payment.findFirst({ where: { id, ...(actor.role === "ADMIN" ? {} : { customerId: actor.id }) }, include: { ...paymentInclude, order: { select: { ...paymentInclude.order.select, amount: true, platformFee: true, tax: true, travelFee: true, addressSnapshot: true } } } });
  if (!row) throw new AppError("Payment not found", 404);
  if (!row.receiptNo) throw new AppError("A receipt is issued once the payment is paid", 409);
  const { name } = await getSetting("general");
  const o = row.order;
  return {
    platform: name, receiptNo: row.receiptNo, paymentNumber: row.number, issuedAt: row.paidAt, method: row.method, channel: row.channel, status: row.status, currency: row.currency,
    order: { number: o.number, service: o.service.title, scheduledAt: o.scheduledAt, slot: o.slot, address: o.addressSnapshot },
    customer: o.customer, provider: { name: o.provider.businessProfile?.businessName ?? o.provider.name },
    lines: { service: Number(o.amount), platformFee: Number(o.platformFee), tax: Number(o.tax), travelFee: Number(o.travelFee), total: Number(row.amount) },
    refundedAmount: Number(row.refundedAmount),
  };
};
export type ReceiptData = Awaited<ReturnType<typeof receipt>>;
const receiptHtml = async (actor: { id: string; role: string }, id: string) => renderReceipt(await receipt(actor, id));

/* --------------------------------------------------- webhook --------------------------------------------------- */
export type WebhookResult = { outcome: "processed" | "ignored" | "duplicate" | "deferred"; paymentId?: string; note?: string };

/**
 * The ONE place gateway notifications are applied (the HTTP webhook and the sandbox helper both end up here).
 * Verified → parsed → recorded by event id (a repeated id is a no-op) → applied in the same transaction as the record,
 * so a failure rolls the record back and the gateway's retry is processed normally.
 */
/** Which gateway a notification on a shared URL belongs to: Stripe signs with `stripe-signature`, the fake sandbox with its own header. */
const gatewayForHeaders = (headers: IncomingHttpHeaders): PaymentGateway => {
  if (headers["stripe-signature"]) return getGateway("stripe");
  if (headers[SIGNATURE_HEADER]) return getGateway("sandbox");
  return getGateway();
};

const processWebhook = async (rawBody: Buffer | undefined, headers: IncomingHttpHeaders, gatewayName?: string): Promise<WebhookResult> => {
  if (!rawBody?.length) throw new AppError("Empty webhook body", 400);
  const gateway = gatewayName ? getGateway(gatewayName) : gatewayForHeaders(headers);
  gateway.verifyWebhook(rawBody, headers);
  const event = await gateway.parseEvent(rawBody);
  if (!event) return { outcome: "ignored", note: "Event type not used" };
  return applyGatewayEvent(gateway.name, event, JSON.parse(rawBody.toString("utf8")) as Prisma.InputJsonValue);
};

/** Records (idempotently by event id) and applies one gateway event. Shared by the webhook and the pull-based reconcile. */
const applyGatewayEvent = async (gatewayName: string, event: GatewayEvent, payload: Prisma.InputJsonValue): Promise<WebhookResult> => {
  const known = await prisma.payment.findUnique({ where: { id: event.paymentId }, select: { id: true } });
  // The event can overtake our own commit of the payment: answer without recording it, so the redelivery is applied.
  if (!known) return { outcome: "deferred", note: "Unknown payment — retry later" };

  const result = await prisma.$transaction(async (tx): Promise<WebhookResult> => {
    const inserted = await tx.paymentEvent.createMany({
      data: [{ eventId: event.id, gateway: gatewayName, type: event.type, paymentId: event.paymentId, outcome: "PROCESSED", occurredAt: event.occurredAt, payload }],
      skipDuplicates: true,
    });
    if (inserted.count === 0) return { outcome: "duplicate", paymentId: event.paymentId };

    const finish = async (applied: boolean, note = ""): Promise<WebhookResult> => {
      if (!applied) await tx.paymentEvent.update({ where: { eventId: event.id }, data: { outcome: "IGNORED", note } });
      return { outcome: applied ? "processed" : "ignored", paymentId: event.paymentId, note };
    };
    const payment = await tx.payment.findUniqueOrThrow({ where: { id: event.paymentId } });
    if (payment.method === "CASH" || payment.gateway !== gatewayName) return finish(false, "Not an online payment of this gateway");
    // The gateway reports what it was paid: it must be exactly what we asked for, otherwise nothing is booked.
    if ((event.amount !== undefined && Math.abs(Number(payment.amount) - event.amount) > 0.009) || (event.currency && event.currency.toUpperCase() !== payment.currency.toUpperCase())) {
      logger.warn("payment event does not match the payment", { paymentId: payment.id, expected: `${payment.amount} ${payment.currency}`, got: `${event.amount} ${event.currency}` });
      return finish(false, "Paid amount or currency does not match the payment");
    }

    switch (event.type) {
      case "payment.succeeded":
        return (await recognizePayment(tx, payment.id, { gatewayRef: event.gatewayRef, fee: event.fee, occurredAt: event.occurredAt, channel: event.channel })) ? finish(true) : finish(false, `Payment is already ${noun(payment.status)}`);
      case "payment.failed":
        if (payment.lastEventAt && event.occurredAt < payment.lastEventAt) return finish(false, "Older than an event already applied");
        return (await failPayment(tx, payment.id, event.failureReason ?? "The payment failed", event.occurredAt)) ? finish(true) : finish(false, `Payment is already ${noun(payment.status)}`);
      case "payment.pending":
        return finish(false, "Still pending at the gateway");
      case "refund.succeeded":
        return finish(false, "Refunds are confirmed synchronously when approved");
    }
  });
  if (result.outcome === "processed") await notifyPaymentEvent(event.paymentId, event.type); // after the commit; never throws
  return result;
};

/**
 * Sandbox "hosted checkout" submit (the website's fake payment page). It builds the notification the gateway would send
 * and feeds it through `processWebhook` — signature check included — so there is no second code path to the PAID state.
 */
const sandboxComplete = async (customerId: string, input: { paymentId: string; cardNumber?: string }) => {
  const gateway = findGateway("sandbox");
  if (env.nodeEnv === "production" || !(gateway instanceof SandboxGateway)) throw new AppError("Not found", 404);
  const payment = await prisma.payment.findFirst({ where: { id: input.paymentId, customerId } });
  if (!payment) throw new AppError("Payment not found", 404);
  if (payment.method === "CASH") throw new AppError("Cash payments are collected by the provider", 409);
  if (payment.status !== "PENDING") throw new AppError(`This payment is already ${noun(payment.status)}`, 409);

  const outcome = sandboxOutcome(payment.method, input.cardNumber);
  const { rawBody, signature } = gateway.buildSignedEvent({ paymentId: payment.id, outcome });
  const result = await processWebhook(rawBody, { [SIGNATURE_HEADER]: signature });
  return { outcome, result, payment: await getMine(customerId, payment.id) };
};

/**
 * SSLCOMMERZ sends the customer's browser back to the API (POST). Success is applied through the SAME validated path as the IPN
 * (the browser post is never trusted); then the customer is redirected to the website.
 */
const gatewayReturn = async (rawBody: Buffer | undefined, headers: IncomingHttpHeaders, outcome: string): Promise<string> => {
  const gateway = findGateway("sslcommerz");
  if (!(gateway instanceof SslcommerzGateway)) throw new AppError("Not found", 404);
  const { paymentId, orderId } = gateway.readReturn(rawBody);
  if (outcome === "success") {
    try {
      const r = await processWebhook(rawBody, headers, "sslcommerz");
      logger.info("sslcommerz return", { applied: r.outcome, note: r.note ?? "", paymentId: r.paymentId ?? paymentId ?? "" });
    } catch (e) { logger.warn("sslcommerz return could not be applied", { error: e instanceof Error ? e.message : "unknown" }); }
    return paymentId ? `${env.appUrl}/checkout/result?payment=${encodeURIComponent(paymentId)}` : `${env.appUrl}/account/payments`;
  }
  return orderId ? `${env.appUrl}/checkout?order=${encodeURIComponent(orderId)}` : `${env.appUrl}/account/my-orders`; // fail / cancel → back to the payment page, the attempt stays open
};

export const paymentService = { checkout, listMine, getMine, receipt, receiptHtml, processWebhook, sandboxComplete, gatewayReturn };

