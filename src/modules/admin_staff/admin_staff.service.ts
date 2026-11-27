import { randomBytes } from "node:crypto";
import { assertCanGrant } from "../admin_roles/grant.js";
import { enqueueEmail } from "../notifications/outbox.js";
import bcrypt from "bcryptjs";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { logger } from "../../utils/logger.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { createResetToken, resetLink, revokeAllSessions } from "../auth/auth.helpers.js";
import { SUPER_ADMIN_KEY } from "../admin_roles/permissions.js";
import type { CreateStaffDto, StaffListQuery, UpdateStaffDto } from "./admin_staff.validation.js";

const include = { adminRole: { select: { id: true, key: true, name: true } } } satisfies Prisma.AccountInclude;
type StaffRow = Prisma.AccountGetPayload<{ include: typeof include }>;

const toStaffDto = (a: StaffRow) => ({
  id: a.id,
  name: a.name,
  email: a.email,
  avatarUrl: a.avatarUrl,
  status: a.status,
  roleId: a.adminRole?.id ?? null,
  roleKey: a.adminRole?.key ?? null,
  roleName: a.adminRole?.name ?? null,
  twoFactorEnabled: a.twoFactorEnabled,
  lastActiveAt: a.lastActiveAt,
  createdAt: a.createdAt,
});

const list = async (q: StaffListQuery) => {
  const pagination = getPagination(q);
  const where: Prisma.AccountWhereInput = {
    role: "ADMIN",
    deletedAt: null,
    ...(q.status ? { status: q.status } : {}),
    ...(q.roleId ? { adminRoleId: q.roleId } : {}),
    ...(q.search ? { OR: [{ name: { contains: q.search, mode: "insensitive" } }, { email: { contains: q.search, mode: "insensitive" } }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.account.findMany({ where, include, orderBy: { [q.sortBy]: q.sortOrder }, skip: pagination.skip, take: pagination.take }),
    prisma.account.count({ where }),
  ]);
  return { items: rows.map(toStaffDto), meta: paginationMeta(pagination, total) };
};

const load = async (id: string) => {
  const staff = await prisma.account.findFirst({ where: { id, role: "ADMIN", deletedAt: null }, include });
  if (!staff) throw new AppError("Staff member not found", 404);
  return staff;
};

const getById = async (id: string) => toStaffDto(await load(id));

/** Number of other ACTIVE super admins — the platform must always keep at least one. */
const otherActiveSuperAdmins = (excludeId: string) =>
  prisma.account.count({
    where: { role: "ADMIN", status: "ACTIVE", deletedAt: null, id: { not: excludeId }, adminRole: { key: SUPER_ADMIN_KEY } },
  });

const assertNotLastSuperAdmin = async (staff: StaffRow) => {
  if (staff.adminRole?.key === SUPER_ADMIN_KEY && staff.status === "ACTIVE" && (await otherActiveSuperAdmins(staff.id)) === 0) {
    throw new AppError("This is the last active Super Admin. Create or promote another one first.", 409);
  }
};

/** E-mails the invitation (through the outbox) — the person sets their own password, then signs in to the admin console. */
const sendInvite = (account: { id: string; name: string; email: string }, token: string) =>
  enqueueEmail({
    userId: account.id, to: account.email, subject: "You're invited to the ServiceHub admin team",
    body: `Hi ${account.name},\n\nYou have been invited to the ServiceHub admin team. Set your password within 3 days using this link:\n\n${resetLink(token)}\n\nThen sign in at ${env.adminUrl}.\n\n— ServiceHub`,
  }).catch((e) => logger.warn("invitation e-mail not queued", { error: e instanceof Error ? e.message : "unknown" }));

/** You can't change, deactivate or remove somebody who holds more power than you (e.g. a Staff-manager switching off a Super Admin). */
const assertCanManage = async (actorId: string, staff: StaffRow) => {
  if (staff.id === actorId || !staff.adminRole) return;
  const role = await prisma.adminRole.findUnique({ where: { id: staff.adminRole.id }, select: { permissions: true } });
  await assertCanGrant(actorId, role?.permissions);
};

/** Creates an INVITED account with an unusable password; the person sets their own via the invite link. */
const create = async (dto: CreateStaffDto, actorId: string) => {
  const email = dto.email.trim().toLowerCase();
  if (await prisma.account.findFirst({ where: { email: { equals: email, mode: "insensitive" } } })) {
    throw new AppError("An account already exists with this email", 409);
  }
  const role = await prisma.adminRole.findUnique({ where: { id: dto.roleId } });
  if (!role) throw new AppError("Role not found", 404);
  await assertCanGrant(actorId, role.permissions);

  const account = await prisma.account.create({
    data: { name: dto.name, email, role: "ADMIN", status: "INVITED", adminRoleId: role.id, password: await bcrypt.hash(randomBytes(24).toString("hex"), 12) },
    include,
  });
  const token = await createResetToken(account.id, 60 * 24 * 3); // invitation valid for 3 days
  if (env.nodeEnv !== "production") logger.info("Staff invitation link generated (development only)", { accountId: account.id, link: resetLink(token) });
  await sendInvite(account, token);
  return { staff: toStaffDto(account), inviteToken: env.nodeEnv === "production" ? undefined : token };
};

const update = async (id: string, dto: UpdateStaffDto, actorId: string) => {
  const staff = await load(id);
  const isSelf = staff.id === actorId;
  await assertCanManage(actorId, staff);

  if (isSelf && (dto.roleId || dto.status)) throw new AppError("You cannot change your own role or status", 403);
  if (staff.status === "INVITED" && dto.status === "ACTIVE") throw new AppError("An invited member becomes active once they set their password", 400);

  let adminRoleId: string | undefined;
  if (dto.roleId && dto.roleId !== staff.adminRole?.id) {
    const role = await prisma.adminRole.findUnique({ where: { id: dto.roleId } });
    if (!role) throw new AppError("Role not found", 404);
    await assertCanGrant(actorId, role.permissions);
    await assertNotLastSuperAdmin(staff); // demoting the last super admin is blocked
    adminRoleId = role.id;
  }
  if (dto.status === "INACTIVE") await assertNotLastSuperAdmin(staff);

  const updated = await prisma.account.update({
    where: { id },
    data: { ...(dto.name ? { name: dto.name } : {}), ...(dto.status ? { status: dto.status } : {}), ...(adminRoleId ? { adminRoleId } : {}) },
    include,
  });
  if (dto.status === "INACTIVE") await revokeAllSessions(id);
  return { before: toStaffDto(staff), after: toStaffDto(updated) };
};

const remove = async (id: string, actorId: string) => {
  const staff = await load(id);
  if (staff.id === actorId) throw new AppError("You cannot delete your own account", 403);
  await assertCanManage(actorId, staff);
  await assertNotLastSuperAdmin(staff);
  await prisma.account.update({ where: { id }, data: { deletedAt: new Date(), status: "INACTIVE" } });
  await revokeAllSessions(id);
  return { id, name: staff.name };
};

/** Issues a fresh invitation link for someone still in INVITED status. */
const resendInvite = async (id: string, actorId: string) => {
  const staff = await load(id);
  await assertCanManage(actorId, staff);
  if (staff.status !== "INVITED") throw new AppError("Only invited members can be re-invited", 400);
  await prisma.passwordResetToken.updateMany({ where: { accountId: id, usedAt: null }, data: { usedAt: new Date() } });
  const token = await createResetToken(id, 60 * 24 * 3);
  if (env.nodeEnv !== "production") logger.info("Staff invitation link re-generated (development only)", { accountId: id, link: resetLink(token) });
  await sendInvite(staff, token);
  return { staff: toStaffDto(staff), inviteToken: env.nodeEnv === "production" ? undefined : token };
};

export const adminStaffService = { list, getById, create, update, remove, resendInvite };
