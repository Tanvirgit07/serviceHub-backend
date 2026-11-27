import { createHmac, timingSafeEqual } from "node:crypto";
import AppError from "../../errors/AppError.js";

/** Header carrying the signature: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` (the timestamp is signed, so it cannot be swapped). */
export const SIGNATURE_HEADER = "x-servicehub-signature";

export const signPayload = (secret: string, rawBody: Buffer | string, nowSeconds = Math.floor(Date.now() / 1000)): string => {
  const mac = createHmac("sha256", secret).update(`${nowSeconds}.`).update(rawBody).digest("hex");
  return `t=${nowSeconds},v1=${mac}`;
};

/** Constant-time check + replay window. Throws 401 on anything wrong; never says which part failed. */
export const verifySignature = (secret: string, rawBody: Buffer | string, header: string | undefined, toleranceSeconds: number, nowSeconds = Math.floor(Date.now() / 1000)): void => {
  const bad = () => new AppError("Invalid webhook signature", 401);
  if (!header) throw bad();
  const parts = Object.fromEntries(header.split(",").map((p) => { const i = p.indexOf("="); return [p.slice(0, i).trim(), p.slice(i + 1).trim()]; }));
  const t = Number(parts.t);
  const given = parts.v1;
  if (!Number.isInteger(t) || typeof given !== "string" || !/^[0-9a-f]{64}$/i.test(given)) throw bad();
  const expected = createHmac("sha256", secret).update(`${t}.`).update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(given, "hex"))) throw bad();
  if (Math.abs(nowSeconds - t) > toleranceSeconds) throw new AppError("Webhook timestamp is outside the allowed window", 401);
};
