import { randomInt } from "node:crypto";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { getPagination, paginationMeta } from "../../utils/pagination.js";
import { sanitizeHtml, stripHtml } from "../../utils/sanitizeHtml.js";
import { localParts } from "../../utils/timezone.js";
import { notify } from "../notifications/notify.js";
import { publish, publishToRole } from "../notifications/realtime.js";
import { assertCashAllowed, newCompletionCode } from "../payments/cash.rules.js";
import { addEvent, computePricing, getActor, loadBookingContext, lockProvider, notifyAll } from "../orders/order.shared.js";

const MAX_OPEN_PER_CUSTOMER = 5;
const REQUEST_TTL_DAYS = 14;
const MIN_OFFER_PRICE = 5;
const CONTACT_PATTERN = /(https?:\/\/|www\.|\b\d[\d\s\-()]{6,}\d\b)/i;

const newReqNumber = () => `REQ-${randomInt(10000, 99999)}${Date.now().toString(36).slice(-3).toUpperCase()}`;

/** Mark any past-due OPEN requests as EXPIRED so lists and guards stay accurate. */
const expireStale = async () => {
  await prisma.serviceRequest.updateMany({
    where: { status: "OPEN", expiresAt: { lt: new Date() } },
    data: { status: "EXPIRED" },
  });
};

const toCustomerDto = (r: {
  id: string; number: string; title: string; categoryName: string | null; description: string; area: string;
  addressId: string | null; preferredDate: Date | null; budget: Prisma.Decimal | null; urgency: string;
  status: string; acceptedOfferId: string | null; orderId: string | null; expiresAt: Date; createdAt: Date;
  offers: {
    id: string; providerId: string; price: Prisma.Decimal; durationMinutes: number; estimatedDate: Date | null;
    message: string; status: string; createdAt: Date;
    provider: { id: string; name: string; businessProfile: { businessName: string; ratingAvg: Prisma.Decimal; ratingCount: number; status: string } | null };
  }[];
}) => ({
  id: r.id,
  number: r.number,
  title: r.title,
  categoryName: r.categoryName,
  description: stripHtml(r.description),
  area: r.area,
  addressId: r.addressId,
  preferredDate: r.preferredDate,
  budget: r.budget !== null ? Number(r.budget) : null,
  urgency: r.urgency,
  status: r.status,
  acceptedOfferId: r.acceptedOfferId,
  orderId: r.orderId,
  expiresAt: r.expiresAt,
  createdAt: r.createdAt,
  offers: r.offers.map((o) => ({
    id: o.id,
    providerId: o.providerId,
    providerName: o.provider.businessProfile?.businessName ?? o.provider.name,
    providerRating: o.provider.businessProfile ? Number(o.provider.businessProfile.ratingAvg) : 0,
    providerReviews: o.provider.businessProfile?.ratingCount ?? 0,
    verified: o.provider.businessProfile?.status === "VERIFIED",
    price: Number(o.price),
    durationMinutes: o.durationMinutes,
    estimatedDate: o.estimatedDate,
    message: stripHtml(o.message),
    status: o.status,
    createdAt: o.createdAt,
  })),
});

/* ------------------------------------------------- Customer ------------------------------------------------- */
const create = async (
  customerId: string,
  input: { title: string; categoryName?: string; description: string; area: string; addressId?: string; preferredDate?: Date; budget?: number; urgency: string },
) => {
  await expireStale();
  const openCount = await prisma.serviceRequest.count({ where: { customerId, status: "OPEN" } });
  if (openCount >= MAX_OPEN_PER_CUSTOMER) {
    throw new AppError(`You can have at most ${MAX_OPEN_PER_CUSTOMER} open service requests at a time. Cancel an old one first.`, 409);
  }

  const cleanTitle = stripHtml(input.title).trim();
  const duplicate = await prisma.serviceRequest.findFirst({
    where: { customerId, status: "OPEN", title: { equals: cleanTitle, mode: "insensitive" } },
    select: { number: true },
  });
  if (duplicate) {
    throw new AppError(`You already have an open request with this title (${duplicate.number}). Wait for offers or cancel it first.`, 409);
  }

  if (input.addressId) {
    const addr = await prisma.address.findFirst({ where: { id: input.addressId, accountId: customerId }, select: { id: true } });
    if (!addr) throw new AppError("Selected address not found", 400);
  }

  const row = await prisma.serviceRequest.create({
    data: {
      number: newReqNumber(),
      customerId,
      title: cleanTitle,
      categoryName: input.categoryName ? stripHtml(input.categoryName).trim() : null,
      description: sanitizeHtml(input.description),
      area: stripHtml(input.area).trim(),
      addressId: input.addressId ?? null,
      preferredDate: input.preferredDate ?? null,
      budget: input.budget !== undefined ? new Prisma.Decimal(input.budget) : null,
      urgency: input.urgency,
      expiresAt: new Date(Date.now() + REQUEST_TTL_DAYS * 86_400_000),
    },
    include: {
      offers: {
        include: { provider: { select: { id: true, name: true, businessProfile: { select: { businessName: true, ratingAvg: true, ratingCount: true, status: true } } } } },
      },
    },
  });
  publishToRole("PROVIDER", "service_request:created", { id: row.id, number: row.number, title: row.title, area: row.area });
  publishToRole("ADMIN", "service_request:created", { id: row.id });
  return toCustomerDto(row);
};

const listMine = async (customerId: string, q: { page?: string; limit?: string; status?: "OPEN" | "ACCEPTED" | "CANCELLED" | "EXPIRED" }) => {
  await expireStale();
  const pg = getPagination(q);
  const where: Prisma.ServiceRequestWhereInput = { customerId, ...(q.status ? { status: q.status } : {}) };
  const [rows, total] = await Promise.all([
    prisma.serviceRequest.findMany({
      where,
      orderBy: [{ createdAt: "desc" }],
      skip: pg.skip,
      take: pg.take,
      include: {
        offers: {
          orderBy: { createdAt: "desc" },
          include: { provider: { select: { id: true, name: true, businessProfile: { select: { businessName: true, ratingAvg: true, ratingCount: true, status: true } } } } },
        },
      },
    }),
    prisma.serviceRequest.count({ where }),
  ]);
  return { items: rows.map(toCustomerDto), meta: paginationMeta(pg, total) };
};

const cancelMine = async (customerId: string, id: string) => {
  const row = await prisma.serviceRequest.findFirst({ where: { id, customerId } });
  if (!row) throw new AppError("Service request not found", 404);
  if (row.status !== "OPEN") throw new AppError("Only open requests can be cancelled", 409);
  await prisma.$transaction([
    prisma.serviceRequest.update({ where: { id }, data: { status: "CANCELLED" } }),
    prisma.serviceRequestOffer.updateMany({ where: { requestId: id, status: "PENDING" }, data: { status: "WITHDRAWN" } }),
  ]);
  return { id, status: "CANCELLED" };
};

const acceptOffer = async (
  customerId: string,
  requestId: string,
  input: { offerId: string; addressId: string; scheduledAt: Date; paymentMethod: "CARD" | "BKASH" | "NAGAD" | "CASH"; notes: string },
) => {
  await expireStale();
  const req = await prisma.serviceRequest.findFirst({
    where: { id: requestId, customerId },
    include: { offers: { where: { id: input.offerId } } },
  });
  if (!req) throw new AppError("Service request not found", 404);
  if (req.status !== "OPEN") throw new AppError("This request is no longer open", 409);
  const offer = req.offers[0];
  if (!offer || offer.status !== "PENDING") throw new AppError("This offer is no longer available", 409);

  const address = await prisma.address.findFirst({ where: { id: input.addressId, accountId: customerId } });
  if (!address) throw new AppError("Choose one of your saved addresses", 400);

  const ctx = await loadBookingContext(offer.providerId);
  if (ctx.business.status !== "VERIFIED" || !ctx.business.isAcceptingOrders) {
    throw new AppError("This provider is currently unavailable or not accepting orders.", 409);
  }
  const key = input.paymentMethod.toLowerCase();
  const enabled = (ctx.platformPayments as Record<string, boolean>)[key] && (ctx.settings.payments as Record<string, boolean>)[key];
  if (!enabled) throw new AppError("This payment method is not accepted for this provider", 400);

  const pricing = computePricing(offer.price, ctx);
  if (input.paymentMethod === "CASH") await assertCashAllowed(customerId, offer.providerId, pricing.total);
  const customer = await getActor(customerId, "CUSTOMER");

  const { order, events } = await prisma.$transaction(async (tx) => {
    const claimed = await tx.serviceRequest.updateMany({
      where: { id: requestId, customerId, status: "OPEN" },
      data: { status: "ACCEPTED", acceptedOfferId: offer.id },
    });
    if (claimed.count !== 1) throw new AppError("This request was already accepted or closed", 409);

    await lockProvider(tx, offer.providerId);
    const start = new Date(input.scheduledAt);
    const end = new Date(start.getTime() + offer.durationMinutes * 60_000);
    const clash = await tx.order.findFirst({
      where: {
        providerId: offer.providerId,
        status: { in: ["PENDING", "CONFIRMED", "IN_PROGRESS"] },
        scheduledAt: { lt: end },
        endsAt: { gt: start },
      },
      select: { number: true },
    });
    if (clash) {
      throw new AppError(`This provider already has another booking (${clash.number}) at that time. Please pick a different time.`, 409);
    }

    await tx.serviceRequestOffer.update({ where: { id: offer.id }, data: { status: "ACCEPTED" } });
    await tx.serviceRequestOffer.updateMany({
      where: { requestId, id: { not: offer.id }, status: "PENDING" },
      data: { status: "REJECTED" },
    });

    const cat = req.categoryName
      ? await tx.category.findFirst({ where: { name: { equals: req.categoryName, mode: "insensitive" } }, select: { id: true } })
      : null;

    const customService = await tx.service.create({
      data: {
        title: req.title,
        description: req.description,
        price: offer.price,
        duration: offer.durationMinutes,
        availability: false,
        status: "PUBLISHED",
        providerId: offer.providerId,
        categoryId: cat?.id ?? null,
      },
    });

    const slotLabel = `${localParts(start, ctx.timezone).time} – ${localParts(end, ctx.timezone).time}`;

    const order = await tx.order.create({
      data: {
        customerId,
        serviceId: customService.id,
        providerId: offer.providerId,
        status: "CONFIRMED",
        scheduledAt: start,
        endsAt: end,
        slot: slotLabel,
        durationMinutes: offer.durationMinutes,
        addressId: address.id,
        addressSnapshot: { label: address.label, line1: address.line1, area: address.area, city: address.city } as Prisma.InputJsonValue,
        notes: input.notes,
        paymentMethod: input.paymentMethod,
        completionCode: newCompletionCode(),
        ...pricing,
      },
    });

    await tx.serviceRequest.update({ where: { id: requestId }, data: { orderId: order.id } });
    const events = [
      await addEvent(tx, order.id, customer, { type: "created", title: "Created from custom request", note: `Accepted offer for ${req.number}`, toStatus: "CONFIRMED" }),
    ];
    return { order, events };
  });

  await notifyAll(order, events);
  await notify({
    userId: offer.providerId,
    type: "BOOKING",
    event: "service_request.offer_accepted",
    title: "Your offer was accepted!",
    body: `The customer accepted your offer for "${req.title}". Order ${order.number} is confirmed.`,
    href: `/provider/p_orders/${order.id}`,
  });

  publishToRole("PROVIDER", "service_request:accepted", { requestId, orderId: order.id });
  publishToRole("ADMIN", "service_request:accepted", { requestId, orderId: order.id });
  return { orderId: order.id, orderNumber: order.number, paymentMethod: input.paymentMethod };
};

/* ------------------------------------------------- Provider ------------------------------------------------- */
const assertVerifiedProvider = async (providerId: string) => {
  const bp = await prisma.businessProfile.findUnique({ where: { accountId: providerId }, select: { status: true, businessName: true } });
  if (!bp || bp.status !== "VERIFIED") {
    throw new AppError("Only verified providers can view and respond to customer service requests", 403);
  }
  return bp;
};

const listForProvider = async (providerId: string, q: { page?: string; limit?: string; search?: string; area?: string; categoryName?: string }) => {
  await assertVerifiedProvider(providerId);
  await expireStale();
  const pg = getPagination(q);
  const filters: Prisma.ServiceRequestWhereInput[] = [{ status: "OPEN" }];
  if (q.search) {
    filters.push({
      OR: [
        { title: { contains: q.search, mode: "insensitive" } },
        { description: { contains: q.search, mode: "insensitive" } },
        { area: { contains: q.search, mode: "insensitive" } },
      ],
    });
  }
  if (q.area) filters.push({ area: { contains: q.area, mode: "insensitive" } });
  if (q.categoryName) filters.push({ categoryName: { equals: q.categoryName, mode: "insensitive" } });

  const where: Prisma.ServiceRequestWhereInput = { AND: filters };
  const [rows, total] = await Promise.all([
    prisma.serviceRequest.findMany({
      where,
      orderBy: [{ createdAt: "desc" }],
      skip: pg.skip,
      take: pg.take,
      include: {
        // Privacy guard: only first name, NEVER email or phone
        customer: { select: { name: true } },
        offers: { where: { providerId } },
        _count: { select: { offers: true } },
      },
    }),
    prisma.serviceRequest.count({ where }),
  ]);

  return {
    items: rows.map((r) => ({
      id: r.id,
      number: r.number,
      title: r.title,
      categoryName: r.categoryName,
      description: stripHtml(r.description),
      area: r.area,
      preferredDate: r.preferredDate,
      budget: r.budget !== null ? Number(r.budget) : null,
      urgency: r.urgency,
      expiresAt: r.expiresAt,
      createdAt: r.createdAt,
      customerFirstName: r.customer.name.split(" ")[0] || "Customer",
      offersCount: r._count.offers,
      myOffer: r.offers[0]
        ? { id: r.offers[0].id, price: Number(r.offers[0].price), durationMinutes: r.offers[0].durationMinutes, message: stripHtml(r.offers[0].message), status: r.offers[0].status }
        : null,
    })),
    meta: paginationMeta(pg, total),
  };
};

const sendOffer = async (
  providerId: string,
  requestId: string,
  input: { price: number; durationMinutes: number; estimatedDate?: Date; message: string },
) => {
  const bp = await assertVerifiedProvider(providerId);
  if (input.price < MIN_OFFER_PRICE) throw new AppError(`Minimum offer price is $${MIN_OFFER_PRICE}`, 400);
  if (CONTACT_PATTERN.test(input.message)) {
    throw new AppError("Do not include phone numbers or external links in your offer. All communication stays on ServiceHub.", 400);
  }
  await expireStale();
  const req = await prisma.serviceRequest.findUnique({ where: { id: requestId } });
  if (!req) throw new AppError("Service request not found", 404);
  if (req.status !== "OPEN") throw new AppError("This request is no longer accepting offers", 409);
  if (req.customerId === providerId) throw new AppError("You cannot send an offer to your own request", 409);

  const offer = await prisma.serviceRequestOffer.upsert({
    where: { requestId_providerId: { requestId, providerId } },
    update: {
      price: new Prisma.Decimal(input.price),
      durationMinutes: input.durationMinutes,
      estimatedDate: input.estimatedDate ?? null,
      message: sanitizeHtml(input.message),
      status: "PENDING",
    },
    create: {
      requestId,
      providerId,
      price: new Prisma.Decimal(input.price),
      durationMinutes: input.durationMinutes,
      estimatedDate: input.estimatedDate ?? null,
      message: sanitizeHtml(input.message),
    },
  });

  await notify({
    userId: req.customerId,
    type: "BOOKING",
    event: "service_request.offer_received",
    title: "New offer on your service request",
    body: `${bp.businessName} sent an offer for "${req.title}".`,
    href: "/account/requests",
  });

  publish(req.customerId, "service_request:offer", { requestId, offerId: offer.id });
  return { id: offer.id, price: Number(offer.price), durationMinutes: offer.durationMinutes, status: offer.status };
};

/* ------------------------------------------------- Admin ------------------------------------------------- */
const listForAdmin = async (q: { page?: string; limit?: string; status?: "OPEN" | "ACCEPTED" | "CANCELLED" | "EXPIRED"; search?: string }) => {
  await expireStale();
  const pg = getPagination(q);
  const where: Prisma.ServiceRequestWhereInput = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.search ? { OR: [{ number: { contains: q.search, mode: "insensitive" } }, { title: { contains: q.search, mode: "insensitive" } }, { area: { contains: q.search, mode: "insensitive" } }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.serviceRequest.findMany({
      where,
      orderBy: [{ createdAt: "desc" }],
      skip: pg.skip,
      take: pg.take,
      include: {
        customer: { select: { id: true, name: true, email: true } },
        _count: { select: { offers: true } },
      },
    }),
    prisma.serviceRequest.count({ where }),
  ]);
  return {
    items: rows.map((r) => ({
      id: r.id,
      number: r.number,
      title: r.title,
      categoryName: r.categoryName,
      description: stripHtml(r.description),
      area: r.area,
      budget: r.budget !== null ? Number(r.budget) : null,
      urgency: r.urgency,
      status: r.status,
      offersCount: r._count.offers,
      orderId: r.orderId,
      customer: r.customer,
      expiresAt: r.expiresAt,
      createdAt: r.createdAt,
    })),
    meta: paginationMeta(pg, total),
  };
};

const removeByAdmin = async (id: string) => {
  const exists = await prisma.serviceRequest.findUnique({ where: { id }, select: { id: true } });
  if (!exists) throw new AppError("Service request not found", 404);
  await prisma.serviceRequest.delete({ where: { id } });
};

export const serviceRequestsService = { create, listMine, cancelMine, acceptOffer, listForProvider, sendOffer, listForAdmin, removeByAdmin };
