import bcrypt from "bcryptjs";
import { enqueueEmail } from "../notifications/outbox.js";
import { verifyRefreshToken } from "../../utils/jwt.js";
import jwt from "jsonwebtoken";
import { prisma } from "../../config/prisma.js";
import { env } from "../../config/env.js";
import AppError from "../../errors/AppError.js";
import { logger } from "../../utils/logger.js";
import type { SignupDto, SigninDto, RefreshTokenDto, ForgotPasswordDto, ResetPasswordDto, AcceptStaffInviteDto } from "./auth.validation.js";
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

const getStaffInvite = async (token: string) => {
  const staff = await prisma.staffMember.findUnique({
    where: { inviteToken: token },
    include: { business: { select: { id: true, businessName: true, logoUrl: true, city: true } } },
  });
  if (!staff || !staff.inviteExpiresAt || staff.inviteExpiresAt < new Date()) {
    throw new AppError("This invitation link is invalid or has expired.", 400);
  }
  return {
    staffId: staff.id,
    name: staff.name,
    email: staff.email,
    phone: staff.phone,
    role: staff.role,
    businessName: staff.business.businessName,
    businessLogo: staff.business.logoUrl,
    city: staff.business.city,
    alreadyLinked: Boolean(staff.accountId),
  };
};

const acceptStaffInvite = async ({ token, password, name, phone }: AcceptStaffInviteDto) => {
  const staff = await prisma.staffMember.findUnique({
    where: { inviteToken: token },
    include: { business: { select: { id: true, businessName: true } } },
  });
  if (!staff || !staff.inviteExpiresAt || staff.inviteExpiresAt < new Date()) {
    throw new AppError("This invitation link is invalid or has expired.", 400);
  }
  if (!staff.email) {
    throw new AppError("This staff profile does not have an email address. Ask your manager to add your email first.", 400);
  }

  const email = normalizeEmail(staff.email);
  const passwordHash = await bcrypt.hash(password, 12);

  const account = await prisma.$transaction(async (tx) => {
    const existing = await tx.account.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
    });

    if (existing && existing.role !== "STAFF") {
      throw new AppError("This email is already registered on ServiceHub as a non-staff account. Ask your manager to use a separate staff email.", 409);
    }

    if (existing) {
      const activeElsewhere = await tx.staffMember.findFirst({
        where: { accountId: existing.id, id: { not: staff.id }, status: "ACTIVE" },
        select: { business: { select: { businessName: true } } },
      });
      if (activeElsewhere) {
        throw new AppError(`This account is already active with ${activeElsewhere.business.businessName}. They must be set to INACTIVE there first.`, 409);
      }
    }

    const acc = existing
      ? await tx.account.update({
          where: { id: existing.id },
          data: {
            password: passwordHash,
            status: "ACTIVE",
            emailVerifiedAt: existing.emailVerifiedAt ?? new Date(),
            name: name?.trim() || staff.name,
            phone: phone?.trim() || staff.phone || existing.phone,
            lastActiveAt: new Date(),
          },
        })
      : await tx.account.create({
          data: {
            name: name?.trim() || staff.name,
            email,
            password: passwordHash,
            role: "STAFF",
            status: "ACTIVE",
            phone: phone?.trim() || staff.phone,
            avatarUrl: staff.avatarUrl,
            emailVerifiedAt: new Date(),
            lastActiveAt: new Date(),
          },
        });

    await tx.staffMember.update({
      where: { id: staff.id },
      data: {
        accountId: acc.id,
        name: name?.trim() || staff.name,
        phone: phone?.trim() || staff.phone,
        inviteToken: null,
        inviteExpiresAt: null,
      },
    });

    return acc;
  });

  const tokens = await issueTokens(account);
  return { ...tokens, account: toAccountDto(account) };
};

export const authService = { signup, signin, adminSignin, refreshAccessToken, logout, forgotPassword, resetPassword, getStaffInvite, acceptStaffInvite };
