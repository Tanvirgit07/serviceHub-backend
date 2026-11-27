import type { PayoutMethod } from "../../generated/prisma/client.js";
import type { PayoutMethodType } from "../../generated/prisma/enums.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { decryptDetails, encryptDetails } from "./payout.crypto.js";

export const MAX_METHODS = 10;
export interface MethodDetails { accountName: string; accountNumber: string; bankName?: string; branch?: string }
export interface MethodInput extends MethodDetails { type: PayoutMethodType; label: string }

const MOBILE = /^(\+?88)?01[3-9]\d{8}$/;
/** Same rules for create and update: banks need a bank name and a plausible account number, wallets a Bangladeshi mobile number. */
export const normalizeDetails = (type: PayoutMethodType, d: MethodDetails): MethodDetails => {
  const accountNumber = d.accountNumber.replace(/[\s-]/g, "");
  if (type === "BANK") {
    if (!d.bankName?.trim()) throw new AppError("Bank name is required for a bank account", 400);
    if (!/^[A-Za-z0-9]{6,34}$/.test(accountNumber)) throw new AppError("Enter a valid account number (6–34 letters or digits)", 400);
  } else if (!MOBILE.test(accountNumber)) throw new AppError("Enter a valid mobile number, e.g. 01712345678", 400);
  return { accountName: d.accountName.trim(), accountNumber, ...(d.bankName?.trim() ? { bankName: d.bankName.trim() } : {}), ...(d.branch?.trim() ? { branch: d.branch.trim() } : {}) };
};

/** Never includes the account number, holder or bank: only what the owner needs to recognise the method. */
export const toMethodDto = (m: Pick<PayoutMethod, "id" | "type" | "label" | "last4" | "isDefault" | "createdAt">) => ({
  id: m.id, type: m.type, label: m.label, last4: m.last4, masked: `•••• ${m.last4}`, isDefault: m.isDefault, createdAt: m.createdAt,
});

const own = async (providerId: string, id: string) => {
  const m = await prisma.payoutMethod.findFirst({ where: { id, providerId, deletedAt: null } });
  if (!m) throw new AppError("Payout method not found", 404);
  return m;
};

const list = async (providerId: string) =>
  (await prisma.payoutMethod.findMany({ where: { providerId, deletedAt: null }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] })).map(toMethodDto);

const create = async (providerId: string, input: MethodInput & { isDefault?: boolean }) => {
  const details = normalizeDetails(input.type, input);
  const row = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`payout-methods:${providerId}`}, 0))`;
    const existing = await tx.payoutMethod.count({ where: { providerId, deletedAt: null } });
    if (existing >= MAX_METHODS) throw new AppError(`You can save at most ${MAX_METHODS} payout methods`, 409);
    const makeDefault = input.isDefault === true || existing === 0;
    if (makeDefault) await tx.payoutMethod.updateMany({ where: { providerId, isDefault: true }, data: { isDefault: false } });
    return tx.payoutMethod.create({ data: { providerId, type: input.type, label: input.label, details: encryptDetails(details, providerId), last4: details.accountNumber.slice(-4), isDefault: makeDefault } });
  });
  return toMethodDto(row);
};

const update = async (providerId: string, id: string, input: Partial<MethodDetails> & { label?: string; isDefault?: boolean }) => {
  const method = await own(providerId, id);
  const touchesDetails = input.accountName !== undefined || input.accountNumber !== undefined || input.bankName !== undefined || input.branch !== undefined;
  let details: { details: string; last4: string } | undefined;
  if (touchesDetails) {
    const merged = normalizeDetails(method.type, { ...decryptDetails<MethodDetails>(method.details, providerId), ...Object.fromEntries(Object.entries(input).filter(([k, v]) => ["accountName", "accountNumber", "bankName", "branch"].includes(k) && v !== undefined)) } as MethodDetails);
    details = { details: encryptDetails(merged, providerId), last4: merged.accountNumber.slice(-4) };
  }
  const row = await prisma.$transaction(async (tx) => {
    if (input.isDefault === true) await tx.payoutMethod.updateMany({ where: { providerId, isDefault: true, id: { not: id } }, data: { isDefault: false } });
    return tx.payoutMethod.update({ where: { id }, data: { ...(input.label !== undefined ? { label: input.label } : {}), ...(input.isDefault === true ? { isDefault: true } : {}), ...details } });
  });
  return toMethodDto(row);
};

const remove = async (providerId: string, id: string) => {
  const method = await own(providerId, id);
  if (await prisma.payout.count({ where: { methodId: id, status: { in: ["REQUESTED", "APPROVED", "PROCESSING"] } } })) throw new AppError("A payout to this method is still in progress", 409);
  await prisma.$transaction(async (tx) => {
    await tx.payoutMethod.update({ where: { id }, data: { deletedAt: new Date(), isDefault: false } });
    if (method.isDefault) {
      const next = await tx.payoutMethod.findFirst({ where: { providerId, deletedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true } });
      if (next) await tx.payoutMethod.update({ where: { id: next.id }, data: { isDefault: true } });
    }
  });
};

export const payoutMethodService = { list, create, update, remove };
