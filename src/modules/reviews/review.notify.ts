import type { Review } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import { notify, notifyAdmins } from "../notifications/notify.js";

export type ReviewEvent = "review.created" | "review.replied" | "review.hidden" | "review.reported";

const context = async (r: Review) => {
  const s = await prisma.service.findUnique({ where: { id: r.serviceId }, select: { title: true } });
  return s?.title ?? "your service";
};

/** Called after the review transaction has committed (new review, provider reply, admin hide, provider report). Never throws (see `notify`). */
export const notifyReview = async (event: ReviewEvent, review: Review): Promise<void> => {
  const service = await context(review);
  switch (event) {
    case "review.created":
      if (review.status === "FLAGGED") {
        // held back by the keyword filter: only the moderators hear about it
        await notifyAdmins("Reviews", { type: "REVIEW", event, title: "Review flagged for moderation", body: `A ${review.rating}★ review of "${service}" matched the keyword filter.`, href: "/reviews" });
      } else {
        await notify({ userId: review.providerId, type: "REVIEW", event, title: `New ${review.rating}★ review`, body: `A customer reviewed "${service}".${review.text ? ` "${review.text.slice(0, 120)}"` : ""}`, href: "/provider/p_reviews", email: review.rating <= 2 });
      }
      break;
    case "review.replied":
      await notify({ userId: review.customerId, type: "REVIEW", event, title: "The provider replied to your review", body: `Your review of "${service}" got a reply.`, href: "/account/reviews", email: true });
      break;
    case "review.hidden":
      await notify({ userId: review.customerId, type: "REVIEW", event, title: "Your review was removed", body: `Your review of "${service}" was removed because it did not follow our review guidelines.`, href: "/account/reviews", email: true });
      await notify({ userId: review.providerId, type: "REVIEW", event, title: "A reported review was removed", body: `A review of "${service}" was taken down after moderation.`, href: "/provider/p_reviews" });
      break;
    case "review.reported":
      await notifyAdmins("Reviews", { type: "REVIEW", event, title: "Review reported", body: `A provider reported a ${review.rating}★ review of "${service}".`, href: "/reviews" });
      break;
  }
};
