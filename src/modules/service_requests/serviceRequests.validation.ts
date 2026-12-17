import { z } from "zod";

const uuid = z.string().uuid();

export const createServiceRequestSchema = z.object({
  body: z.object({
    title: z.string().trim().min(3, "Title must be at least 3 characters").max(120),
    categoryName: z.string().trim().max(80).optional(),
    description: z.string().trim().min(10, "Please describe what you need (at least 10 characters)").max(2000),
    area: z.string().trim().min(2, "Area is required").max(100),
    addressId: uuid.optional(),
    preferredDate: z.coerce.date().optional(),
    budget: z.coerce.number().positive().max(1_000_000).optional(),
    urgency: z.enum(["FLEXIBLE", "THIS_WEEK", "URGENT"]).default("FLEXIBLE"),
  }).strict(),
});

export const createOfferSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    price: z.coerce.number().min(5, "Minimum offer price is $5").max(1_000_000),
    durationMinutes: z.coerce.number().int().min(15).max(1440).default(60),
    estimatedDate: z.coerce.date().optional(),
    message: z.string().trim().min(5, "Write a short message to the customer").max(1000),
  }).strict(),
});

export const acceptOfferSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    offerId: uuid,
    addressId: uuid,
    scheduledAt: z.coerce.date(),
    paymentMethod: z.enum(["CARD", "BKASH", "NAGAD", "CASH"]).default("CARD"),
    notes: z.string().trim().max(1000).default(""),
  }).strict(),
});

export const listServiceRequestsQuery = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: z.enum(["OPEN", "ACCEPTED", "CANCELLED", "EXPIRED"]).optional(),
  search: z.string().trim().max(100).optional(),
  area: z.string().trim().max(100).optional(),
  categoryName: z.string().trim().max(80).optional(),
}).strict();

export const idParamSchema = z.object({ params: z.object({ id: uuid }) });
