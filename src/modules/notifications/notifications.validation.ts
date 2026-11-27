import { z } from "zod";

const uuid = z.string().uuid("Invalid id");
const idParam = z.object({ params: z.object({ id: uuid }) });
const pageParams = { page: z.string().optional(), limit: z.string().optional() };
const flag = z.enum(["true", "false"]).transform((v) => v === "true");

export const notificationQuery = z.object({
  ...pageParams, type: z.enum(["BOOKING", "PAYMENT", "MESSAGE", "REVIEW", "REFUND", "SYSTEM"]).optional(), unread: flag.optional(),
}).strict();
export const pageQuery = z.object(pageParams).strict();
export const messagesQuery = z.object({
  before: z.string().datetime({ message: "before must be an ISO date" }).transform((v) => new Date(v)).optional(),
  limit: z.string().regex(/^[1-9]\d{0,2}$/, "limit must be a positive integer").transform(Number).optional(),
}).strict();

const text = (min: number, max: number, what: string) => z.string().trim().min(min, `${what} is required`).max(max, `${what} is at most ${max} characters`);

const startConversation = z.object({
  body: z.object({ participantId: uuid, orderId: uuid.optional(), message: text(1, 2000, "Message").optional() }).strict(),
});
const sendMessage = z.object({ params: idParam.shape.params, body: z.object({ body: text(1, 2000, "Message") }).strict() });

const href = z.string().trim().max(200).regex(/^\/[A-Za-z0-9/_\-?=&.#%]*$/, "Link must be a path such as /account/my-orders").optional();
const broadcast = z.object({
  body: z.object({
    title: text(3, 140, "Title"), body: text(3, 500, "Message"), href,
    audience: z.enum(["ALL", "CUSTOMERS", "PROVIDERS", "ADMINS"]),
    channels: z.array(z.enum(["in_app", "email"])).min(1, "Choose at least one channel").default(["in_app"]),
  }).strict(),
});

export const notificationsValidation = { idParam, startConversation, sendMessage, broadcast };
