import bcrypt from "bcryptjs";
import { enqueueEmail } from "../notifications/outbox.js";
import { verifyRefreshToken } from "../../utils/jwt.js";
import jwt from "jsonwebtoken";
import { prisma } from "../../config/prisma.js";
import { env } from "../../config/env.js";
import AppError from "../../errors/AppError.js";
import { logger } from "../../utils/logger.js";
import type { SignupDto, SigninDto, RefreshTokenDto, ForgotPasswordDto, ResetPasswordDto } from "./auth.validation.js";
import {
  assertAccountUsable, createResetToken, findValidResetToken, issueTokens, resetLink, revokeAllSessions, toAccountDto,
} from "./auth.helpers.js";

const normalizeEmail = (email: string) => email.trim().toLowerCase();

const findByEmail = (email: string) =>
  prisma.account.findFirst({
    where: { email: { equals: normalizeEmail(email), mode: "insensitive" } },
    include: { adminRole: true },
  });

const signup = async (payload: SignupDto) => {
  const { name, password, role = "CUSTOMER" } = payload;
  const email = normalizeEmail(payload.email);

  if (await findByEmail(email)) {
    throw new AppError("An account already exists with this email", 409);
  }

  const account = await prisma.account.create({
    data: { name, email, password: await bcrypt.hash(password, 12), role },
    select: { id: true, name: true, email: true, role: true, createdAt: true, updateAt: true },
  });

  return account;
};

/** Shared by customer/provider and admin sign-in; `audience` keeps the two apps separate. */
const authenticate = async ({ email, password }: SigninDto, audience: "public" | "admin") => {
  const account = await findByEmail(email);
  // Same message for unknown email / wrong password so accounts cannot be enumerated.
  if (!account || !(await bcrypt.compare(password, account.password))) {
    throw new AppError("Invalid credentials", 401);
  }

  if (audience === "admin" && account.role !== "ADMIN") throw new AppError("Invalid credentials", 401);
  if (audience === "public" && account.role === "ADMIN") {
    throw new AppError("Administrators must sign in through the admin console", 403);
  }

  assertAccountUsable(account);

  await prisma.account.update({ where: { id: account.id }, data: { lastActiveAt: new Date() } });
  const tokens = await issueTokens(account);
  return { ...tokens, account: toAccountDto(account) };
};

const signin = (dto: SigninDto) => authenticate(dto, "public");
const adminSignin = (dto: SigninDto) => authenticate(dto, "admin");

const refreshAccessToken = async (refreshToken: RefreshTokenDto["refreshToken"]) => {
  const decoded = verifyRefreshToken(refreshToken);

  const session = await prisma.refreshSession.findUnique({ where: { id: decoded.sessionId }, include: { account: true } });
  if (!session) throw new AppError("Invalid refresh session", 401);
  if (session.revokedAt) throw new AppError("Refresh session has been revoked", 401);
  if (session.expiresAt < new Date()) throw new AppError("Refresh session has expired", 401);
  if (!(await bcrypt.compare(refreshToken, session.tokenHash))) throw new AppError("Invalid refresh token", 401);

  // A suspended / deactivated / deleted account can no longer extend its session.
  assertAccountUsable(session.account);

  const accessToken = jwt.sign(
    { id: session.account.id, email: session.account.email, role: session.account.role },
    env.jwt.accessSecret,
    { expiresIn: env.jwt.accessExpiresIn as jwt.SignOptions["expiresIn"], algorithm: "HS256" },
  );
  return { accessToken };
};

const logout = async (refreshToken: RefreshTokenDto["refreshToken"]) => {
  const decoded = verifyRefreshToken(refreshToken);
  const session = await prisma.refreshSession.findUnique({ where: { id: decoded.sessionId } });
  if (!session) throw new AppError("Invalid refresh session", 401);
  await prisma.refreshSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
  return null;
};

/**
 * Always answers the same way (no account enumeration). Until an e-mail provider is wired in (Phase 9)
 * the link is written to the server log in development, and also returned by the API in development/test.
 */
const forgotPassword = async ({ email }: ForgotPasswordDto) => {
  const account = await findByEmail(email);
  let devToken: string | undefined;

  if (account && !account.deletedAt && account.status !== "SUSPENDED") {
    const token = await createResetToken(account.id, 60);
    if (env.nodeEnv !== "production") {
      devToken = token;
      logger.info("Password reset link generated (development only)", { accountId: account.id, link: resetLink(token) });
    }
    // the e-mail goes through the outbox (retry + back-off); without SMTP settings it waits there, so a missing mail setup never breaks the request
    await enqueueEmail({
      userId: account.id, to: account.email, subject: "Reset your ServiceHub password",
      body: `Hi ${account.name},\n\nSomebody asked to reset the password of your ServiceHub account. Open this link within 60 minutes to choose a new one:\n\n${resetLink(token)}\n\nIf this wasn't you, ignore this e-mail — your password stays as it is.\n\n— ServiceHub`,
    }).catch((e) => logger.warn("reset e-mail not queued", { error: e instanceof Error ? e.message : "unknown" }));
  }

  return env.nodeEnv === "production" ? null : { devResetToken: devToken ?? null };
};

const resetPassword = async ({ token, password }: ResetPasswordDto) => {
  const record = await findValidResetToken(token);
  if (!record) throw new AppError("This reset link is invalid or has expired", 400);
  if (record.account.deletedAt || record.account.status === "SUSPENDED") throw new AppError("This reset link is invalid or has expired", 400);

  await prisma.$transaction([
    prisma.account.update({
      where: { id: record.accountId },
      data: {
        password: await bcrypt.hash(password, 12),
        // finishing an invitation activates the account; other statuses stay as they are
        ...(record.account.status === "INVITED" ? { status: "ACTIVE", emailVerifiedAt: new Date() } : {}),
      },
    }),
    prisma.passwordResetToken.update({ where: { id: record.id }, data: { usedAt: new Date() } }),
    prisma.passwordResetToken.updateMany({ where: { accountId: record.accountId, usedAt: null }, data: { usedAt: new Date() } }),
  ]);
  await revokeAllSessions(record.accountId);
  return null;
};

export const authService = { signup, signin, adminSignin, refreshAccessToken, logout, forgotPassword, resetPassword };
