import { prisma } from "../../config/prisma.js";
import { OrderStatus } from "../../generated/prisma/enums.js";
import type { Role } from "../../generated/prisma/enums.js";
import AppError from "../../errors/AppError.js";
import { orderCustomerService } from "./order.customer.service.js";
import { orderProviderService } from "./order.provider.service.js";
import { addEvent, computePricing, getActor, loadBookingContext } from "./order.shared.js";
import { notifyOrderEvent } from "./order.notify.js";

/**
 * Legacy `/order` endpoints (the first customer/provider UI). They keep their payloads (the order row with its
 * service and customer) but every state change goes through the same state machine as the new endpoints.
 */
interface CreateOrderPayload {
    customerId: string;
    serviceId: string;
}

interface UpdateOrderStatusPayload {
    orderId: string;
    status: OrderStatus;
}

const withRelations = {
    service: true,
    customer: { select: { id: true, name: true, email: true } },
} as const;

// 1. Create Order
const createOrder = async (payload: CreateOrderPayload) => {

    const service = await prisma.service.findUnique({
        where: {
            id: payload.serviceId
        }
    });

    if (!service) {
        throw new AppError("Service not found", 404);
    }

    if (!service.availability) {
        throw new AppError("Service is not available", 400);
    }

    // no schedule here (that is what POST /orders is for) — the money is still snapshotted
    const ctx = await loadBookingContext(service.providerId).catch(() => null);
    const price = Number(service.price);
    const pricing = ctx ? computePricing(price, ctx) : { amount: price, platformFee: 0, tax: 0, travelFee: 0, total: price };
    const customer = await getActor(payload.customerId, "CUSTOMER");

    const { order, event } = await prisma.$transaction(async (tx) => {
        const order = await tx.order.create({
            data: {
                customerId: payload.customerId,
                serviceId: payload.serviceId,
                providerId: service.providerId,
                ...pricing
            },
            include: {
                service: true
            }
        });
        const event = await addEvent(tx, order.id, customer, { type: "created", title: "Order placed", toStatus: "PENDING" });
        return { order, event };
    });
    await notifyOrderEvent(order, event);

    return order;
};


// 2. Get Customer's Orders
const getMyOrders = async (customerId: string) => {

    const orders = await prisma.order.findMany({
        where: {
            customerId
        },
        include: {
            service: true
        },
        orderBy: {
            createdAt: "desc"
        }
    });

    return orders;
};


// 3. Get Single Order — only the customer, the provider of the order or an admin (anyone else: 404)
const getOrderById = async (orderId: string, user: { id: string; role: Role }) => {

    const order = await prisma.order.findFirst({
        where: {
            id: orderId,
            ...(user.role === "ADMIN" ? {} : { OR: [{ customerId: user.id }, { providerId: user.id }] })
        },
        include: withRelations
    });

    if (!order) {
        throw new AppError("Order not found", 404);
    }

    return order;
};


// 4. Cancel Order
const cancelOrder = async (
    orderId: string,
    customerId: string
) => {
    await orderCustomerService.cancelMine(customerId, orderId, "");
    return prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: withRelations });
};


// 5. Get Provider's Orders
const getProviderOrders = async (providerId: string) => {

    const orders = await prisma.order.findMany({
        where: {
            providerId
        },
        include: withRelations,
        orderBy: {
            createdAt: "desc"
        }
    });

    return orders;
};


// 6. Update Order Status (provider) — maps onto the provider actions of the state machine
const STATUS_ACTION = {
    CONFIRMED: "accept",
    IN_PROGRESS: "start",
    COMPLETED: "complete",
    CANCELLED: "cancel",
} as const;

const updateOrderStatus = async (
    payload: UpdateOrderStatusPayload,
    providerId: string
) => {
    const action = STATUS_ACTION[payload.status as keyof typeof STATUS_ACTION];
    if (!action) {
        throw new AppError(`An order cannot be moved to ${payload.status.toLowerCase().replace("_", " ")} manually`, 409);
    }

    await orderProviderService.act(providerId, payload.orderId, action);
    return prisma.order.findUniqueOrThrow({ where: { id: payload.orderId }, include: withRelations });
};


export const orderService = {
    createOrder,
    getMyOrders,
    getOrderById,
    cancelOrder,
    getProviderOrders,
    updateOrderStatus
};
