import { randomBytes } from "node:crypto";
import type { PayoutMethodType } from "../../../generated/prisma/enums.js";
import type { MethodDetails } from "../payoutMethod.service.js";
import { bkashDisburse } from "./bkash.payout.js";

export interface PayoutDisbursementRequest {
  payoutId: string;
  payoutNumber: string;
  amount: number;
  currency: string;
  methodType: PayoutMethodType;
  details: MethodDetails;
}

export interface PayoutDisbursementResult {
  gateway: string;
  reference: string;
}

export interface PayoutGateway {
  name: string;
  disburse(req: PayoutDisbursementRequest): Promise<PayoutDisbursementResult>;
}

const sandboxPayoutGateway: PayoutGateway = {
  name: "sandbox_auto",
  async disburse(req) {
    const code = randomBytes(4).toString("hex").toUpperCase();
    return {
      gateway: "sandbox_auto",
      reference: `AUTO-${req.methodType}-${code}`,
    };
  },
};

const bkashPayoutGateway: PayoutGateway = {
  name: "bkash_b2c",
  async disburse(req) {
    const trxID = await bkashDisburse({
      amount: req.amount,
      currency: req.currency,
      receiverMsisdn: req.details.accountNumber,
      invoiceNo: req.payoutNumber,
    });
    return { gateway: "bkash_b2c", reference: trxID };
  },
};

export const isBkashDisbursementConfigured = () =>
  Boolean(
    process.env.BKASH_APP_KEY?.trim() &&
      process.env.BKASH_APP_SECRET?.trim() &&
      process.env.BKASH_USERNAME?.trim() &&
      process.env.BKASH_PASSWORD?.trim(),
  );

export const getPayoutGateway = (methodType: PayoutMethodType): PayoutGateway => {
  if (methodType === "BKASH" && isBkashDisbursementConfigured()) {
    return bkashPayoutGateway;
  }
  return sandboxPayoutGateway;
};
