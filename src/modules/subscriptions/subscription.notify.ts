import { notify, notifyAdmins } from "../notifications/notify.js";

const HREF = "/provider/p_billing";
const money = (n: number, cur: string) => `${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur}`;

export const notifySubscription = async (providerId: string, event: string, title: string, body: string, opts: { email?: boolean } = {}) =>
  notify({ userId: providerId, type: "PAYMENT", event: `subscription.${event}`, title, body, href: HREF, email: opts.email ?? true });

export const notifyInvoicePending = async (providerId: string, number: string, amount: number, currency: string, planName: string) => {
  await notifySubscription(providerId, "invoice_pending", "Payment needed for your plan", `Invoice ${number}: ${money(amount, currency)} for the ${planName} plan. Your plan starts as soon as the payment is confirmed.`);
  await notifyAdmins("Payments", { type: "PAYMENT", event: "subscription.invoice_pending", title: "Subscription payment to confirm", body: `${number}: ${money(amount, currency)} (${planName})`, href: "/subscriptions" });
};
