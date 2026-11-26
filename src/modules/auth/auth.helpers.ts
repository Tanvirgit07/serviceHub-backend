import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import type { Account } from "../../generated/prisma/client.js";
import { buildPermissions, normalizePermissions, SUPER_ADMIN_KEY } from "../admin_roles/permissions.js";

type AccountWithRole = Account & { adminRole?: { key: string; name: string; permissions: unknown } | null };

/** Blocks sign-in / refresh for accounts that are not allowed to use the platform. */
export const assertAccountUsable = (account: Pick<Account, "status" | "deletedAt">) => {
  if (account.deletedAt) throw new AppError("Invalid credentials", 401);
  if (account.status === "SUSPENDED") throw new AppError("Your account has been suspended. Please contact support.", 403);
  if (account.status === "INACTIVE") throw new AppError("Your account is inactive. Please contact support.", 403);
  if (account.status === "INVITED") throw new AppError("Please set your password using the invitation link first.", 403);
};

/** Public shape of an account (never includes the password hash). */
export const toAccountDto = (account: AccountWithRole) => ({
  id: account.id,
  name: account.name,
  email: account.email,
  role: account.role,
  phone: account.phone,
  avatarUrl: account.avatarUrl,
  status: account.status,
  ...(account.role === "ADMIN"
    ? {
        adminRole: account.adminRole ? { key: account.adminRole.key, name: account.adminRole.name } : null,
        permissions: account.adminRole?.key === SUPER_ADMIN_KEY ? fullAccess() : normalizePermissions(account.adminRole?.permissions),
        twoFactorEnabled: account.twoFactorEnabled,
      }
    : {}),
});

/** Super admin always has every permission, whatever is stored on the role. */
const fullAccess = () => buildPermissions(() => true);

/** Creates a refresh session + signed access / refresh tokens for an account. */
export const issueTokens = async (account: Pick<Account, "id" | "email" | "role">) => {
  const sessionId = randomUUID();
  const accessToken = jwt.sign({ id: account.id, email: account.email, role: account.role }, env.jwt.accessSecret, {
    expiresIn: env.jwt.accessExpiresIn as jwt.SignOptions["expiresIn"],
  });
  const refreshToken = jwt.sign({ id: account.id, sessionId }, env.jwt.refreshSecret, {
    expiresIn: env.jwt.refreshExpiresIn as jwt.SignOptions["expiresIn"],
  });
  const decoded = jwt.decode(refreshToken) as { exp: number };
  await prisma.refreshSession.create({
    data: { id: sessionId, accountId: account.id, tokenHash: await bcrypt.hash(refreshToken, 10), expiresAt: new Date(decoded.exp * 1000) },
  });
  return { accessToken, refreshToken };
};

/** Revokes every active refresh session of an account (suspension, password change, deletion). */
export const revokeAllSessions = (accountId: string, exceptSessionId?: string) =>
  prisma.refreshSession.updateMany({
    where: { accountId, revokedAt: null, ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}) },
    data: { revokedAt: new Date() },
  });

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Creates a single-use password-reset / invitation token. Only the hash is stored. */
export const createResetToken = async (accountId: string, ttlMinutes = 60) => {
  const token = randomBytes(32).toString("hex");
  await prisma.passwordResetToken.create({
    data: { accountId, tokenHash: sha256(token), expiresAt: new Date(Date.now() + ttlMinutes * 60_000) },
  });
  return token;
};

export const findValidResetToken = (token: string) =>
  prisma.passwordResetToken.findFirst({
    where: { tokenHash: sha256(token), usedAt: null, expiresAt: { gt: new Date() } },
    include: { account: true },
  });

export const resetLink = (token: string) => `${env.appUrl}/reset-password?token=${token}`;
