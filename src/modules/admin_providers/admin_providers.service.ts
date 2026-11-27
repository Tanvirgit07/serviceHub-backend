import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { revokeAllSessions } from "../auth/auth.helpers.js";
import type { ProviderListQuery } from "./admin_providers.validation.js";

const include = {
  businessProfile: true,
  services: { where: { deletedAt: null }, select: { id: true, _count: { select: { orders: true } } } },
} satisfies Prisma.AccountInclude;

type ProviderRow = Prisma.AccountGetPayload<{ include: typeof include }>;

/** Shape for the admin Providers table. Plan / verification / earnings arrive in later phases. */
const toProviderDto = (a: ProviderRow) => ({
  id: a.id,
  name: a.name,
  email: a.email,
  phone: a.phone,
  avatarUrl: a.avatarUrl,
  status: a.status,
  businessName: a.businessProfile?.businessName ?? null,
  businessAddress: a.businessProfile?.address ?? null,
  servicesCount: a.services.length,
  ordersCount: a.services.reduce((n, s) => n + s._count.orders, 0),
  createdAt: a.createdAt,
  lastActiveAt: a.lastActiveAt,
});

const list = async (q: ProviderListQuery) => {
  const pagination = getPagination(q);
  const where: Prisma.AccountWhereInput = {
    role: "PROVIDER",
    deletedAt: null,
    ...(q.status ? { status: q.status } : {}),
    ...(q.search
      ? { OR: [
          { name: { contains: q.search, mode: "insensitive" } },
          { email: { contains: q.search, mode: "insensitive" } },
          { phone: { contains: q.search, mode: "insensitive" } },
          { businessProfile: { businessName: { contains: q.search, mode: "insensitive" } } },
        ] }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.account.findMany({ where, include, orderBy: { [q.sortBy]: q.sortOrder }, skip: pagination.skip, take: pagination.take }),
    prisma.account.count({ where }),
  ]);
  return { items: rows.map(toProviderDto), meta: paginationMeta(pagination, total) };
};

const getById = async (id: string) => {
  const account = await prisma.account.findFirst({
    where: { id, role: "PROVIDER", deletedAt: null },
    include: { ...include, services: { where: { deletedAt: null }, orderBy: { createAt: "desc" }, take: 20, select: { id: true, title: true, price: true, availability: true, createAt: true, _count: { select: { orders: true } } } } },
  });
  if (!account) throw new AppError("Provider not found", 404);
  return {
    ...toProviderDto(account as unknown as ProviderRow),
    businessProfile: account.businessProfile,
    services: account.services.map((s) => ({ id: s.id, title: s.title, price: s.price, availability: s.availability, createdAt: s.createAt, ordersCount: s._count.orders })),
  };
};

const setStatus = async (id: string, status: "ACTIVE" | "INACTIVE" | "SUSPENDED") => {
  const account = await prisma.account.findFirst({ where: { id, role: "PROVIDER", deletedAt: null } });
  if (!account) throw new AppError("Provider not found", 404);
  await prisma.account.update({ where: { id }, data: { status } });
  if (status !== "ACTIVE") await revokeAllSessions(id);
  return { id, name: account.name, previousStatus: account.status, status };
};

export const adminProvidersService = { list, getById, setStatus };
