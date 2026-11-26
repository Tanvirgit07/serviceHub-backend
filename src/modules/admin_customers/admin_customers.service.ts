import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { revokeAllSessions } from "../auth/auth.helpers.js";
import type { CustomerListQuery } from "./admin_customers.validation.js";

type Status = "ACTIVE" | "INACTIVE" | "SUSPENDED";

const listInclude = {
  addresses: { orderBy: [{ isDefault: "desc" as const }, { createdAt: "asc" as const }], take: 1, select: { city: true } },
  _count: { select: { customerOrders: true } },
} satisfies Prisma.AccountInclude;

type CustomerRow = Prisma.AccountGetPayload<{ include: typeof listInclude }>;

/** Shape used by the admin Customers table. `totalSpent` becomes real in Phase 7 (payments). */
export const toCustomerDto = (a: CustomerRow) => ({
  id: a.id,
  name: a.name,
  email: a.email,
  phone: a.phone,
  avatarUrl: a.avatarUrl,
  city: a.addresses[0]?.city ?? null,
  status: a.status,
  ordersCount: a._count.customerOrders,
  totalSpent: 0,
  createdAt: a.createdAt,
  lastActiveAt: a.lastActiveAt,
});

const whereFor = (q: Partial<CustomerListQuery>): Prisma.AccountWhereInput => ({
  role: "CUSTOMER",
  deletedAt: null,
  ...(q.status ? { status: q.status } : {}),
  ...(q.city ? { addresses: { some: { city: { equals: q.city, mode: "insensitive" as const } } } } : {}),
  ...(q.search
    ? { OR: [
        { name: { contains: q.search, mode: "insensitive" as const } },
        { email: { contains: q.search, mode: "insensitive" as const } },
        { phone: { contains: q.search, mode: "insensitive" as const } },
      ] }
    : {}),
});

const list = async (q: CustomerListQuery) => {
  const pagination = getPagination(q);
  const where = whereFor(q);
  const [rows, total] = await Promise.all([
    prisma.account.findMany({ where, include: listInclude, orderBy: { [q.sortBy]: q.sortOrder }, skip: pagination.skip, take: pagination.take }),
    prisma.account.count({ where }),
  ]);
  return { items: rows.map(toCustomerDto), meta: paginationMeta(pagination, total) };
};

const getById = async (id: string) => {
  const account = await prisma.account.findFirst({
    where: { id, role: "CUSTOMER", deletedAt: null },
    include: {
      ...listInclude,
      addresses: { orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] },
      customerOrders: { orderBy: { createdAt: "desc" }, take: 10, include: { service: { select: { id: true, title: true, price: true } } } },
    },
  });
  if (!account) throw new AppError("Customer not found", 404);
  return {
    ...toCustomerDto({ ...account, addresses: account.addresses.slice(0, 1) }),
    addresses: account.addresses,
    recentOrders: account.customerOrders.map((o) => ({ id: o.id, status: o.status, createdAt: o.createdAt, service: o.service })),
  };
};

const setStatus = async (id: string, status: Status) => {
  const account = await prisma.account.findFirst({ where: { id, role: "CUSTOMER", deletedAt: null } });
  if (!account) throw new AppError("Customer not found", 404);
  await prisma.account.update({ where: { id }, data: { status } });
  if (status !== "ACTIVE") await revokeAllSessions(id);
  return { id, name: account.name, previousStatus: account.status, status };
};

const bulkSetStatus = async (ids: string[], status: Status) => {
  const accounts = await prisma.account.findMany({ where: { id: { in: ids }, role: "CUSTOMER", deletedAt: null }, select: { id: true } });
  const found = accounts.map((a) => a.id);
  await prisma.account.updateMany({ where: { id: { in: found } }, data: { status } });
  if (status !== "ACTIVE") await prisma.refreshSession.updateMany({ where: { accountId: { in: found }, revokedAt: null }, data: { revokedAt: new Date() } });
  return { updated: found.length, skipped: ids.length - found.length, status, ids: found };
};

/** Soft delete: the row is kept (orders reference it) but the customer disappears and can no longer sign in. */
const remove = async (id: string) => {
  const account = await prisma.account.findFirst({ where: { id, role: "CUSTOMER", deletedAt: null } });
  if (!account) throw new AppError("Customer not found", 404);
  await prisma.account.update({ where: { id }, data: { deletedAt: new Date(), status: "INACTIVE" } });
  await revokeAllSessions(id);
  return { id, name: account.name };
};

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  // prefix formula-looking values so spreadsheets don't execute them (CSV injection)
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

const exportCsv = async (q: Partial<CustomerListQuery>) => {
  const rows = await prisma.account.findMany({ where: whereFor(q), include: listInclude, orderBy: { createdAt: "desc" }, take: 5000 });
  const header = ["id", "name", "email", "phone", "city", "status", "orders", "joined", "lastActive"];
  const lines = rows.map((r) => {
    const d = toCustomerDto(r);
    return [d.id, d.name, d.email, d.phone, d.city, d.status, d.ordersCount, d.createdAt.toISOString(), d.lastActiveAt?.toISOString()].map(csvCell).join(",");
  });
  return [header.join(","), ...lines].join("\n");
};

export const adminCustomersService = { list, getById, setStatus, bulkSetStatus, remove, exportCsv };
