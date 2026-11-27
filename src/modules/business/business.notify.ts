import { notify, notifyAdmins } from "../notifications/notify.js";

const COPY = {
  verify: { title: "Business verified", body: (n: string, note: string) => `${n} is verified. Your services can now be published.${note}`, email: true },
  reject: { title: "Verification rejected", body: (n: string, note: string) => `We couldn't verify ${n}.${note} Fix the issue and upload your documents again.`, email: true },
  suspend: { title: "Business suspended", body: (n: string, note: string) => `${n} was suspended.${note} Contact support if you think this is a mistake.`, email: true },
  reactivate: { title: "Business reactivated", body: (n: string, note: string) => `${n} is active again.${note}`, email: true },
} as const;

/** After an admin decision on a business. */
export const notifyBusinessDecision = async (decision: keyof typeof COPY, ownerId: string, name: string, note: string) => {
  const c = COPY[decision];
  await notify({ userId: ownerId, type: "SYSTEM", event: `business.${decision}`, title: c.title, body: c.body(name, note ? ` ${note}` : ""), href: "/provider/p_profile", email: c.email });
};

/** A provider (re)submitted documents and now waits in the verification queue. */
export const notifyVerificationQueued = async (name: string) =>
  notifyAdmins("Businesses", { type: "SYSTEM", event: "business.verification_queued", title: "Business waiting for verification", body: `${name} uploaded documents for review.`, href: "/verifications" });
