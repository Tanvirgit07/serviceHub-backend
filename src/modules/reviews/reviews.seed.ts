import { prisma } from "../../config/prisma.js";
import { lockRatingTargets, recalcRatings } from "./review.shared.js";

/** Demo reviews on COMPLETED demo orders (ORD-9004, 9007–9010), one with a provider reply. Idempotent: an order that already has a review is skipped. */
const DEMO_REVIEWS: { number: string; rating: number; text: string; reply?: string }[] = [
  { number: "ORD-9004", rating: 5, text: "The electrician explained every fault in the written report and fixed the loose switchboard on the spot. Very professional.", reply: "Thank you for the kind words, we are glad the report was useful!" },
  { number: "ORD-9007", rating: 5, text: "AC is cooling like new again. Arrived on time and cleaned up after the job." },
  { number: "ORD-9008", rating: 4, text: "Thorough cleaning, the kitchen looks great. Took a little longer than the estimate.", reply: "Thanks for the feedback, we will keep the time estimates tighter." },
  { number: "ORD-9009", rating: 3, text: "Fans were installed correctly but the cable finishing could have been neater." },
  { number: "ORD-9010", rating: 4, text: "Good service and fair price. Would book again." },
];

export const seedDemoReviews = async () => {
  for (const d of DEMO_REVIEWS) {
    const order = await prisma.order.findUnique({ where: { number: d.number }, select: { id: true, status: true, customerId: true, serviceId: true, providerId: true, review: { select: { id: true } } } });
    if (!order || order.status !== "COMPLETED" || order.review) continue;
    const businessId = (await prisma.businessProfile.findUnique({ where: { accountId: order.providerId }, select: { id: true } }))?.id ?? null;
    const review = await prisma.review.create({
      data: { orderId: order.id, customerId: order.customerId, serviceId: order.serviceId, providerId: order.providerId, businessId, rating: d.rating, text: d.text },
    });
    if (d.reply) await prisma.reviewReply.create({ data: { reviewId: review.id, authorId: order.providerId, text: d.reply } });
  }
  // aggregates are always recomputed from the rows (never incremented), so re-running the seed also repairs them
  const all = await prisma.review.findMany({ distinct: ["serviceId"], select: { serviceId: true, businessId: true } });
  for (const r of all) {
    await prisma.$transaction(async (tx) => {
      await lockRatingTargets(tx, r.serviceId, r.businessId);
      await recalcRatings(tx, r.serviceId, r.businessId);
    });
  }
};
