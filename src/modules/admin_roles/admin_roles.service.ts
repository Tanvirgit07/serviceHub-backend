import { prisma } from "../../config/prisma.js";
import { assertCanGrant } from "./grant.js";
import AppError from "../../errors/AppError.js";
import { normalizePermissions, SUPER_ADMIN_KEY } from "./permissions.js";
import type { CreateRoleDto, UpdateRoleDto } from "./admin_roles.validation.js";

const toDto = (r: { id: string; key: string; name: string; description: string; system: boolean; permissions: unknown; createdAt: Date; updatedAt: Date; _count?: { accounts: number } }) => ({
  id: r.id,
  key: r.key,
  name: r.name,
  description: r.description,
  system: r.system,
  permissions: normalizePermissions(r.permissions),
  userCount: r._count?.accounts ?? 0,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

const slugify = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

const list = async () => {
  const roles = await prisma.adminRole.findMany({
    include: { _count: { select: { accounts: { where: { deletedAt: null } } } } },
    orderBy: [{ system: "desc" }, { createdAt: "asc" }],
  });
  return roles.map(toDto);
};

const getById = async (id: string) => {
  const role = await prisma.adminRole.findUnique({ where: { id }, include: { _count: { select: { accounts: { where: { deletedAt: null } } } } } });
  if (!role) throw new AppError("Role not found", 404);
  return toDto(role);
};

const create = async (dto: CreateRoleDto, actorId: string) => {
  let permissions = normalizePermissions(dto.permissions);
  if (dto.copyFromId) {
    const source = await prisma.adminRole.findUnique({ where: { id: dto.copyFromId } });
    if (!source) throw new AppError("The role to copy from was not found", 404);
    permissions = normalizePermissions(source.permissions);
  }
  await assertCanGrant(actorId, permissions);
  const key = slugify(dto.name);
  if (!key) throw new AppError("Role name must contain letters or numbers", 400);
  if (await prisma.adminRole.findFirst({ where: { OR: [{ key }, { name: { equals: dto.name, mode: "insensitive" } }] } })) {
    throw new AppError("A role with this name already exists", 409);
  }
  const role = await prisma.adminRole.create({ data: { key, name: dto.name, description: dto.description, system: false, permissions }, include: { _count: { select: { accounts: true } } } });
  return toDto(role);
};

const update = async (id: string, dto: UpdateRoleDto, actorId: string) => {
  const role = await prisma.adminRole.findUnique({ where: { id } });
  if (!role) throw new AppError("Role not found", 404);
  if (role.key === SUPER_ADMIN_KEY && (dto.permissions || dto.name)) throw new AppError("The Super Admin role cannot be modified", 403);
  if (role.system && dto.name && dto.name !== role.name) throw new AppError("Built-in roles cannot be renamed", 403);
  if (dto.name && dto.name.toLowerCase() !== role.name.toLowerCase()) {
    if (await prisma.adminRole.findFirst({ where: { name: { equals: dto.name, mode: "insensitive" }, id: { not: id } } })) throw new AppError("A role with this name already exists", 409);
  }
  if (dto.permissions) await assertCanGrant(actorId, mergeDeep(role.permissions, dto.permissions));
  const updated = await prisma.adminRole.update({
    where: { id },
    data: {
      ...(dto.name ? { name: dto.name } : {}),
      ...(dto.description !== undefined ? { description: dto.description } : {}),
      ...(dto.permissions ? { permissions: normalizePermissions(mergeDeep(role.permissions, dto.permissions)) } : {}),
    },
    include: { _count: { select: { accounts: { where: { deletedAt: null } } } } },
  });
  return toDto(updated);
};

/** Merges per-module action flags so a partial permissions payload only changes what it names. */
const mergeDeep = (current: unknown, patch: Record<string, Record<string, boolean | undefined> | undefined>) => {
  const base = normalizePermissions(current) as unknown as Record<string, Record<string, boolean>>;
  for (const [m, actions] of Object.entries(patch)) {
    if (!actions) continue;
    for (const [a, v] of Object.entries(actions)) if (typeof v === "boolean") base[m][a] = v;
  }
  return base;
};

const remove = async (id: string) => {
  const role = await prisma.adminRole.findUnique({ where: { id }, include: { _count: { select: { accounts: { where: { deletedAt: null } } } } } });
  if (!role) throw new AppError("Role not found", 404);
  if (role.system) throw new AppError("Built-in roles cannot be deleted", 403);
  if (role._count.accounts > 0) throw new AppError(`This role is assigned to ${role._count.accounts} staff member(s). Reassign them first.`, 409);
  await prisma.adminRole.delete({ where: { id } });
  return { id, name: role.name };
};

export const adminRolesService = { list, getById, create, update, remove };
