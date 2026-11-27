import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { stripHtml } from "../../utils/sanitizeHtml.js";
import { dayRangeUtc } from "../../utils/timezone.js";
import { getSetting } from "../platform/platform.service.js";
import { num, toCents } from "./money.js";
import { getEffectivePlan } from "../subscriptions/plan.shared.js";

type Db = Prisma.TransactionClient | typeof prisma;
export type CommissionSource = "provider_category_rule" | "provider_rule" | "category_rule" | "category" | "default";
export interface ResolvedCommission { rate: number; source: CommissionSource; ruleId: string | null; /** percentage points the provider's subscription plan took off `rate` (0 / absent = none) */ planDiscount?: number }

const activeAt = (at: Date): Prisma.CommissionRuleWhereInput => ({
  active: true, AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: at } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: at } }] }],
});

/**
 * Commission precedence (most specific wins; among equals the newest rule):
 * rule(provider+category) ▶ rule(provider) ▶ rule(category) ▶ Category.commissionRate ▶ Settings → Commission default.
 */
export const resolveCommission = async (categoryId?: string | null, providerId?: string | null, at = new Date(), db: Db = prisma): Promise<ResolvedCommission> => {
  const base = await resolveBaseCommission(categoryId, providerId, at, db);
  // Phase 11: a paid plan takes points off the platform / category rate. A rate negotiated for this provider by name is left alone (no stacking).
  if (!providerId || base.source === "provider_rule" || base.source === "provider_category_rule") return base;
  const discount = Number((await getEffectivePlan(providerId, at)).commissionDiscount);
  return discount > 0 ? { ...base, rate: Math.max(0, Math.round((base.rate - discount) * 100) / 100), planDiscount: discount } : base;
};

const resolveBaseCommission = async (categoryId?: string | null, providerId?: string | null, at = new Date(), db: Db = prisma): Promise<ResolvedCommission> => {
  const scopes: { source: CommissionSource; where: Prisma.CommissionRuleWhereInput }[] = [];
  if (providerId && categoryId) scopes.push({ source: "provider_category_rule", where: { providerId, categoryId } });
  if (providerId) scopes.push({ source: "provider_rule", where: { providerId, categoryId: null } });
  if (categoryId) scopes.push({ source: "category_rule", where: { providerId: null, categoryId } });
  for (const s of scopes) {
    const rule = await db.commissionRule.findFirst({ where: { ...s.where, ...activeAt(at) }, orderBy: [{ createdAt: "desc" }, { id: "asc" }], select: { id: true, rate: true } });
    if (rule) return { rate: Number(rule.rate), source: s.source, ruleId: rule.id };
  }
  if (categoryId) {
    const c = await db.category.findUnique({ where: { id: categoryId }, select: { commissionRate: true } });
    if (c?.commissionRate !== null && c?.commissionRate !== undefined) return { rate: Number(c.commissionRate), source: "category", ruleId: null };
  }
  return { rate: (await getSetting("commission")).defaultRate, source: "default", ruleId: null };
};

/* ------------------------------------------- rules CRUD (admin) ------------------------------------------- */
const include = { provider: { select: { id: true, name: true, businessProfile: { select: { businessName: true } } } }, category: { select: { id: true, name: true } } } satisfies Prisma.CommissionRuleInclude;
type RuleRow = Prisma.CommissionRuleGetPayload<{ include: typeof include }>;
export const toRuleDto = (r: RuleRow) => ({
  id: r.id, rate: Number(r.rate), reason: r.reason, active: r.active, startsAt: r.startsAt, endsAt: r.endsAt,
  scope: r.providerId && r.categoryId ? "provider_category" : r.providerId ? "provider" : "category",
  provider: r.provider ? { id: r.provider.id, name: r.provider.businessProfile?.businessName ?? r.provider.name } : null,
  category: r.category, createdAt: r.createdAt, updatedAt: r.updatedAt,
});

export interface RuleInput { providerId?: string | null; categoryId?: string | null; rate: number; reason: string; startsAt?: Date | null; endsAt?: Date | null; active: boolean }

/** Two active rules for the same scope may not be live at the same time — otherwise "which one applies" would be a coin flip. */
const assertNoOverlap = async (r: { providerId: string | null; categoryId: string | null; startsAt: Date | null; endsAt: Date | null; active: boolean }, exceptId?: string) => {
  if (!r.active) return;
  const and: Prisma.CommissionRuleWhereInput[] = [];
  if (r.endsAt) and.push({ OR: [{ startsAt: null }, { startsAt: { lt: r.endsAt } }] });
  if (r.startsAt) and.push({ OR: [{ endsAt: null }, { endsAt: { gt: r.startsAt } }] });
  const clash = await prisma.commissionRule.findFirst({
    where: { providerId: r.providerId, categoryId: r.categoryId, active: true, ...(exceptId ? { id: { not: exceptId } } : {}), AND: and },
    select: { id: true },
  });
  if (clash) throw new AppError("An active rule for the same provider/category already covers that period. Deactivate or shorten it first.", 409);
};

const assertTargets = async (providerId: string | null, categoryId: string | null) => {
  if (!providerId && !categoryId) throw new AppError("Choose a provider and/or a category", 400);
  if (providerId && !(await prisma.account.findFirst({ where: { id: providerId, role: "PROVIDER", deletedAt: null }, select: { id: true } }))) throw new AppError("Provider not found", 404);
  if (categoryId && !(await prisma.category.findUnique({ where: { id: categoryId }, select: { id: true } }))) throw new AppError("Category not found", 404);
};

const get = async (id: string) => {
  const row = await prisma.commissionRule.findUnique({ where: { id }, include });
  if (!row) throw new AppError("Commission rule not found", 404);
  return row;
};

export interface RuleListQuery { page?: string; limit?: string; providerId?: string; categoryId?: string; active?: boolean; search?: string }
const list = async (q: RuleListQuery) => {
  const pagination = getPagination(q);
  const where: Prisma.CommissionRuleWhereInput = {
    ...(q.providerId ? { providerId: q.providerId } : {}), ...(q.categoryId ? { categoryId: q.categoryId } : {}), ...(q.active !== undefined ? { active: q.active } : {}),
    ...(q.search ? { OR: [{ reason: { contains: q.search, mode: "insensitive" } }, { category: { name: { contains: q.search, mode: "insensitive" } } }, { provider: { OR: [{ name: { contains: q.search, mode: "insensitive" } }, { businessProfile: { is: { businessName: { contains: q.search, mode: "insensitive" } } } }] } }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.commissionRule.findMany({ where, include, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: pagination.skip, take: pagination.take }),
    prisma.commissionRule.count({ where }),
  ]);
  const defaults = { defaultRate: (await getSetting("commission")).defaultRate };
  return { items: rows.map(toRuleDto), meta: { ...paginationMeta(pagination, total), ...defaults } };
};

const create = async (adminId: string, input: RuleInput) => {
  const providerId = input.providerId ?? null; const categoryId = input.categoryId ?? null;
  await assertTargets(providerId, categoryId);
  const startsAt = input.startsAt ?? null; const endsAt = input.endsAt ?? null;
  await assertNoOverlap({ providerId, categoryId, startsAt, endsAt, active: input.active });
  const row = await prisma.commissionRule.create({ data: { providerId, categoryId, rate: input.rate, reason: stripHtml(input.reason).trim(), startsAt, endsAt, active: input.active, createdById: adminId }, include });
  return { rule: toRuleDto(row), after: toRuleDto(row) };
};

const update = async (id: string, input: Partial<Omit<RuleInput, "providerId" | "categoryId">>) => {
  const before = await get(id);
  const next = {
    providerId: before.providerId, categoryId: before.categoryId, startsAt: input.startsAt === undefined ? before.startsAt : input.startsAt,
    endsAt: input.endsAt === undefined ? before.endsAt : input.endsAt, active: input.active ?? before.active,
  };
  if (next.startsAt && next.endsAt && next.startsAt >= next.endsAt) throw new AppError("endsAt must be after startsAt", 400);
  await assertNoOverlap(next, id);
  const row = await prisma.commissionRule.update({
    where: { id }, include,
    data: { ...(input.rate !== undefined ? { rate: input.rate } : {}), ...(input.reason !== undefined ? { reason: stripHtml(input.reason).trim() } : {}), startsAt: next.startsAt, endsAt: next.endsAt, active: next.active },
  });
  return { rule: toRuleDto(row), before: toRuleDto(before), after: toRuleDto(row) };
};

const remove = async (id: string) => {
  const before = await get(id);
  await prisma.commissionRule.delete({ where: { id } });
  return { before: toRuleDto(before) };
};

/* ------------------------------------------- earnings report (admin) ------------------------------------------- */
export interface ReportQuery { /** YYYY-MM-DD in the platform timezone, inclusive */ from?: string; to?: string }

/** Platform income per category / provider / month, read from the ledger (PLATFORM_REVENUE net of refunds), so it always agrees with the books. */
const report = async (q: ReportQuery) => {
  const [general, commission] = await Promise.all([getSetting("general"), getSetting("commission")]);
  const from = q.from ? dayRangeUtc(q.from, general.timezone).start : undefined;
  const to = q.to ? dayRangeUtc(q.to, general.timezone).end : undefined;
  const where: Prisma.LedgerEntryWhereInput = { account: "PLATFORM_REVENUE", ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) } } : {}) };
  const perOrder = await prisma.ledgerEntry.groupBy({ by: ["orderId", "direction"], where, _sum: { amount: true } });
  const net = new Map<string, number>();
  for (const r of perOrder) if (r.orderId) net.set(r.orderId, (net.get(r.orderId) ?? 0) + (r.direction === "CREDIT" ? 1 : -1) * toCents(r._sum.amount ?? 0));
  const orderIds = [...net.keys()];
  const orders = orderIds.length ? await prisma.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, providerId: true, commissionRate: true, service: { select: { category: { select: { id: true, name: true } } } }, provider: { select: { name: true, businessProfile: { select: { businessName: true } } } } } }) : [];
  const byCategory = new Map<string, { id: string | null; name: string; revenue: number; orders: number }>();
  const byProvider = new Map<string, { id: string; name: string; revenue: number; orders: number }>();
  let revenue = 0; let rateWeighted = 0;
  for (const o of orders) {
    const cents = net.get(o.id) ?? 0;
    revenue += cents; rateWeighted += num(o.commissionRate) * cents;
    const cat = o.service.category; const ck = cat?.id ?? "none";
    const c = byCategory.get(ck) ?? { id: cat?.id ?? null, name: cat?.name ?? "Uncategorised", revenue: 0, orders: 0 };
    c.revenue += cents; c.orders += 1; byCategory.set(ck, c);
    const p = byProvider.get(o.providerId) ?? { id: o.providerId, name: o.provider.businessProfile?.businessName ?? o.provider.name, revenue: 0, orders: 0 };
    p.revenue += cents; p.orders += 1; byProvider.set(o.providerId, p);
  }
  const money = <T extends { revenue: number }>(x: T) => ({ ...x, revenue: x.revenue / 100 });
  const sorted = <T extends { revenue: number }>(m: Map<string, T>) => [...m.values()].sort((a, b) => b.revenue - a.revenue).map(money);

  const monthly = await prisma.$queryRaw<{ month: string; revenue: Prisma.Decimal }[]>`
    SELECT to_char(("createdAt" AT TIME ZONE ${general.timezone}), 'YYYY-MM') AS month,
           SUM(CASE WHEN "direction" = 'CREDIT' THEN "amount" ELSE -"amount" END) AS revenue
    FROM "LedgerEntry"
    WHERE "account" = 'PLATFORM_REVENUE' ${from ? Prisma.sql`AND "createdAt" >= ${from}` : Prisma.empty} ${to ? Prisma.sql`AND "createdAt" < ${to}` : Prisma.empty}
    GROUP BY 1 ORDER BY 1`;
  return {
    currency: general.currency,
    settings: { defaultRate: commission.defaultRate, platformFee: commission.platformFee },
    totals: { revenue: revenue / 100, orders: orders.length, averageRate: revenue ? Math.round((rateWeighted / revenue) * 100) / 100 : 0 },
    byCategory: sorted(byCategory), byProvider: sorted(byProvider).slice(0, 20),
    monthly: monthly.map((m) => ({ month: m.month, revenue: Number(m.revenue) })),
  };
};

export const commissionService = { list, create, update, remove, report };
