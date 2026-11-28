import type { ReceiptData } from "./payment.service.js";

const esc = (v: unknown): string => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

/** A self-contained, print-friendly HTML receipt. Every dynamic value is escaped. */
export const renderReceipt = (r: ReceiptData): string => {
  const money = (n: number) => `${esc(r.currency)} ${n.toFixed(2)}`;
  const row = (label: string, n: number) => `<tr><td>${esc(label)}</td><td class="r">${money(n)}</td></tr>`;
  const address = r.order.address && typeof r.order.address === "object" ? Object.values(r.order.address as Record<string, unknown>).filter(Boolean).join(", ") : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Receipt ${esc(r.receiptNo)}</title>
<style>
body{font:14px/1.5 system-ui,sans-serif;color:#111;max-width:640px;margin:32px auto;padding:0 16px}
h1{font-size:20px;margin:0}.muted{color:#666}table{width:100%;border-collapse:collapse;margin:16px 0}
td{padding:6px 0;border-bottom:1px solid #eee}.r{text-align:right}.total td{font-weight:700;border-top:2px solid #111}
@media print{body{margin:0}}
</style></head><body>
<h1>${esc(r.platform)} — Payment receipt</h1>
<p class="muted">Receipt ${esc(r.receiptNo)} · Payment ${esc(r.paymentNumber)} · ${esc(r.issuedAt ? new Date(r.issuedAt).toUTCString() : "")}</p>
<p><strong>${esc(r.customer.name)}</strong><br>${esc(r.customer.email)}</p>
<p>Order <strong>${esc(r.order.number)}</strong> · ${esc(r.order.service)}<br>Provider: ${esc(r.provider.name)}${r.order.slot ? `<br>Slot: ${esc(r.order.slot)}` : ""}${address ? `<br>${esc(address)}` : ""}</p>
<table>
${row("Service", r.lines.service)}${row("Platform fee", r.lines.platformFee)}${row("Tax", r.lines.tax)}${row("Travel fee", r.lines.travelFee)}
<tr class="total"><td>Total paid (${esc(r.channel ?? r.method.toLowerCase())})</td><td class="r">${money(r.lines.total)}</td></tr>
${r.refundedAmount > 0 ? row("Refunded", -r.refundedAmount) : ""}
</table>
<p class="muted">Status: ${esc(r.status.replace(/_/g, " ").toLowerCase())}. This is a computer-generated receipt.</p>
</body></html>`;
};
