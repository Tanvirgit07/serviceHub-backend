import type { Review } from "../../generated/prisma/client.js";

export type ReviewEvent = "review.created" | "review.replied" | "review.hidden";

/**
 * Called after the review transaction has committed (new review, provider reply, admin hide). Intentionally a no-op:
 * Phase 9 (notifications) fills it in, the call sites already exist so nothing else has to change.
 */
export const notifyReview = async (_event: ReviewEvent, _review: Review): Promise<void> => {};
