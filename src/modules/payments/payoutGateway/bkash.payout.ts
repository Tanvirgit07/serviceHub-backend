import AppError from "../../../errors/AppError.js";

interface BkashDisburseInput {
  amount: number;
  currency: string;
  receiverMsisdn: string;
  invoiceNo: string;
}

const baseUrl = () =>
  (process.env.BKASH_BASE_URL || "https://tokenized.sandbox.bka.sh/v1.2.0-beta").replace(/\/+$/, "");

async function getGrantToken(): Promise<string> {
  const res = await fetch(`${baseUrl()}/tokenized/checkout/token/grant`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      username: process.env.BKASH_USERNAME || "",
      password: process.env.BKASH_PASSWORD || "",
    },
    body: JSON.stringify({
      app_key: process.env.BKASH_APP_KEY || "",
      app_secret: process.env.BKASH_APP_SECRET || "",
    }),
  });
  const json = (await res.json().catch(() => null)) as { id_token?: string; statusMessage?: string } | null;
  if (!res.ok || !json?.id_token) {
    throw new AppError(json?.statusMessage || "Could not authenticate with bKash B2C API", 502);
  }
  return json.id_token;
}

/** Sends money from the platform's bKash merchant wallet to the provider's personal/merchant bKash number. */
export async function bkashDisburse(input: BkashDisburseInput): Promise<string> {
  const idToken = await getGrantToken();
  const res = await fetch(`${baseUrl()}/tokenized/checkout/payment/b2cPayment`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: idToken,
      "X-App-Key": process.env.BKASH_APP_KEY || "",
    },
    body: JSON.stringify({
      amount: input.amount.toFixed(2),
      currency: input.currency || "BDT",
      receiverMSISDN: input.receiverMsisdn,
      merchantInvoiceNumber: input.invoiceNo,
    }),
  });
  const json = (await res.json().catch(() => null)) as { trxID?: string; statusMessage?: string; transactionStatus?: string } | null;
  if (!res.ok || !json?.trxID) {
    throw new AppError(json?.statusMessage || "bKash disbursement failed", 502);
  }
  return json.trxID;
}
