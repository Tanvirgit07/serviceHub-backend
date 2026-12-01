import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getSetting } from "../platform/platform.service.js";
import { listOrders, type OrderListQuery } from "../orders/order.list.js";
import { applyTransition, detailInclude, toDetailDto } from "../orders/order.shared.js";
import { verifyCompletionCode } from "../orders/order.provider.service.js";
import { isCashCodeOrder } from "../payments/cash.rules.js";

const requireStaffProfile = async (accountId: string) => {
  const staff = await prisma.staffMember.findUnique({
    where: { accountId },
    include: {
      business: { select: { id: true, accountId: true, businessName: true, logoUrl: true, phone: true, city: true, address: true } },
    },
  });
  if (!staff) throw new AppError("Staff profile not found for this account", 404);
  return staff;
};

const getMe = async (accountId: string) => {
  const staff = await requireStaffProfile(accountId);
  return {
    id: staff.id,
    name: staff.name,
    role: staff.role,
    skills: staff.skills,
    phone: staff.phone,
    email: staff.email,
    status: staff.status,
    payType: staff.payType,
    payAmount: Number(staff.payAmount),
    avatarUrl: staff.avatarUrl,
    joinedAt: staff.joinedAt,
    business: staff.business,
  };
};

const listMyOrders = async (accountId: string, q: OrderListQuery) => {
  const staff = await requireStaffProfile(accountId);
  return listOrders({ OR: [{ assignedStaffId: staff.id }, { staffAssignments: { some: { staffId: staff.id } } }] }, q, "provider");
};

const getMyOrder = async (accountId: string, orderId: string) => {
  const staff = await requireStaffProfile(accountId);
  const [row, { timezone }] = await Promise.all([
    prisma.order.findFirst({
      where: { id: orderId, OR: [{ assignedStaffId: staff.id }, { staffAssignments: { some: { staffId: staff.id } } }] },
      include: detailInclude,
    }),
    getSetting("general"),
  ]);
  if (!row) throw new AppError("Order not found", 404);
  return toDetailDto(row, timezone);
};

const actOnOrder = async (accountId: string, orderId: string, action: "start" | "complete", code?: string) => {
  const staff = await requireStaffProfile(accountId);
  if (staff.status !== "ACTIVE") throw new AppError("Your staff status is not active. Contact your manager.", 403);

  const order = await prisma.order.findFirst({
    where: { id: orderId, OR: [{ assignedStaffId: staff.id }, { staffAssignments: { some: { staffId: staff.id } } }] },
  });
  if (!order) throw new AppError("Order not found", 404);
  if (order.assignedStaffId && order.assignedStaffId !== staff.id) {
    throw new AppError("Only the Lead Staff assigned to this job can start or complete it.", 403);
  }

  if (action === "start" && order.status !== "CONFIRMED") {
    throw new AppError("Only confirmed jobs can be started.", 409);
  }
  if (action === "complete" && order.status !== "CONFIRMED" && order.status !== "IN_PROGRESS") {
    throw new AppError("Only confirmed or in-progress jobs can be completed.", 409);
  }
  if (order.paymentMethod !== "CASH" && order.paymentStatus !== "PAID") {
    throw new AppError(
      action === "start"
        ? "Customer must complete online payment before starting this job."
        : "Customer must complete online payment before this job can be marked as completed.",
      409,
      "PAYMENT_REQUIRED",
    );
  }
  if (action === "complete" && isCashCodeOrder(order)) {
    await verifyCompletionCode(order, code);
  }

  const now = new Date();
  const to = action === "start" ? "IN_PROGRESS" : "COMPLETED";
  const updated = await applyTransition(
    order,
    to,
    { id: accountId, name: `${staff.name} (Staff)`, role: "PROVIDER" },
    {
      type: action === "start" ? "started" : "completed",
      title: action === "start" ? `Work started by ${staff.name}` : `Marked as completed by ${staff.name}`,
      data: action === "start" ? { startedAt: now } : { completedAt: now, startedAt: order.startedAt ?? now },
    },
  );
  return { id: updated.id, status: updated.status };
};

const getEarnings = async (accountId: string) => {
  const staff = await requireStaffProfile(accountId);
  const [entries, completedJobs] = await Promise.all([
    prisma.staffLedgerEntry.findMany({
      where: { staffId: staff.id },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
    prisma.order.count({
      where: {
        status: "COMPLETED",
        OR: [{ assignedStaffId: staff.id }, { staffAssignments: { some: { staffId: staff.id } } }],
      },
    }),
  ]);

  let unpaidTotal = 0;
  let paidTotal = 0;
  for (const e of entries) {
    const amt = Number(e.amount);
    if (e.status === "UNPAID") unpaidTotal += amt;
    else paidTotal += amt;
  }

  return {
    payType: staff.payType,
    payAmount: Number(staff.payAmount),
    unpaidTotal: Number(unpaidTotal.toFixed(2)),
    paidTotal: Number(paidTotal.toFixed(2)),
    completedJobs,
    entries: entries.map((e) => ({ ...e, amount: Number(e.amount) })),
  };
};

export const staffPortalService = { getMe, listMyOrders, getMyOrder, actOnOrder, getEarnings };
