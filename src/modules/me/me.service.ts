import bcrypt from "bcryptjs";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { revokeAllSessions, toAccountDto } from "../auth/auth.helpers.js";
import type { AddressDto, UpdatePreferencesDto, UpdateProfileDto } from "./me.validation.js";

export const DEFAULT_PREFERENCES = {
  notifications: { booking: true, payment: true, messages: true, promotions: false, email: true, sms: false, push: true },
  privacy: { showProfile: true, analytics: false },
};

const loadAccount = async (id: string) => {
  const account = await prisma.account.findUnique({ where: { id }, include: { adminRole: true, businessProfile: true } });
  if (!account || account.deletedAt) throw new AppError("Account not found", 404);
  return account;
};

const getMe = async (id: string) => {
  const account = await loadAccount(id);
  return {
    ...toAccountDto(account),
    createdAt: account.createdAt,
    lastActiveAt: account.lastActiveAt,
    businessProfile: account.businessProfile
      ? { id: account.businessProfile.id, businessName: account.businessProfile.businessName, phone: account.businessProfile.phone, address: account.businessProfile.address }
      : null,
  };
};

const updateMe = async (id: string, dto: UpdateProfileDto) => {
  await prisma.account.update({ where: { id }, data: dto });
  return getMe(id);
};

const changePassword = async (id: string, currentPassword: string, newPassword: string, keepSessionId?: string) => {
  const account = await loadAccount(id);
  if (!(await bcrypt.compare(currentPassword, account.password))) throw new AppError("Current password is incorrect", 400);
  await prisma.account.update({ where: { id }, data: { password: await bcrypt.hash(newPassword, 12) } });
  // every other device has to sign in again
  await revokeAllSessions(id, keepSessionId);
  return null;
};

/* ------------------------------- addresses ------------------------------- */
const listAddresses = (accountId: string) =>
  prisma.address.findMany({ where: { accountId }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] });

const createAddress = async (accountId: string, dto: AddressDto) => {
  const count = await prisma.address.count({ where: { accountId } });
  const makeDefault = count === 0 || dto.isDefault === true; // the first address is always the default
  return prisma.$transaction(async (tx) => {
    if (makeDefault) await tx.address.updateMany({ where: { accountId, isDefault: true }, data: { isDefault: false } });
    return tx.address.create({ data: { ...dto, area: dto.area ?? null, accountId, isDefault: makeDefault } });
  });
};

const ownAddress = async (accountId: string, id: string) => {
  const address = await prisma.address.findFirst({ where: { id, accountId } });
  if (!address) throw new AppError("Address not found", 404);
  return address;
};

const updateAddress = async (accountId: string, id: string, dto: Partial<AddressDto>) => {
  const current = await ownAddress(accountId, id);
  return prisma.$transaction(async (tx) => {
    if (dto.isDefault === true) await tx.address.updateMany({ where: { accountId, isDefault: true, id: { not: id } }, data: { isDefault: false } });
    // the only/current default cannot be switched off directly — pick another address as default instead
    const isDefault = dto.isDefault === false && current.isDefault ? true : dto.isDefault ?? current.isDefault;
    return tx.address.update({ where: { id }, data: { ...dto, isDefault } });
  });
};

const deleteAddress = async (accountId: string, id: string) => {
  const address = await ownAddress(accountId, id);
  await prisma.$transaction(async (tx) => {
    await tx.address.delete({ where: { id } });
    if (address.isDefault) {
      const next = await tx.address.findFirst({ where: { accountId }, orderBy: { createdAt: "asc" } });
      if (next) await tx.address.update({ where: { id: next.id }, data: { isDefault: true } });
    }
  });
  return null;
};

/* ------------------------------ preferences ------------------------------ */
const getPreferences = async (accountId: string) => {
  const pref = await prisma.userPreference.findUnique({ where: { accountId } });
  return {
    notifications: { ...DEFAULT_PREFERENCES.notifications, ...((pref?.notifications as object) ?? {}) },
    privacy: { ...DEFAULT_PREFERENCES.privacy, ...((pref?.privacy as object) ?? {}) },
  };
};

const updatePreferences = async (accountId: string, dto: UpdatePreferencesDto) => {
  const current = await getPreferences(accountId);
  const next = {
    notifications: { ...current.notifications, ...(dto.notifications ?? {}) },
    privacy: { ...current.privacy, ...(dto.privacy ?? {}) },
  };
  await prisma.userPreference.upsert({
    where: { accountId },
    update: next,
    create: { accountId, ...next },
  });
  return next;
};

/** Avatar upload — Cloudinary is loaded lazily so the API still boots without Cloudinary credentials. */
const uploadAvatar = async (id: string, file: Express.Multer.File) => {
  const { uploadImage } = await import("../../utils/imageUpload.js");
  const { url } = await uploadImage(file, "servicehub/avatars");
  await prisma.account.update({ where: { id }, data: { avatarUrl: url } });
  return { avatarUrl: url };
};

export const meService = {
  getMe, updateMe, changePassword, listAddresses, createAddress, updateAddress, deleteAddress, getPreferences, updatePreferences, uploadAvatar,
};
