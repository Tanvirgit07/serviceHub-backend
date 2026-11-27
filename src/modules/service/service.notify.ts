import { notify, notifyAdmins } from "../notifications/notify.js";

const COPY: Record<string, { title: string; body: (t: string, r: string) => string } | undefined> = {
  approve: { title: "Service published", body: (t) => `"${t}" was approved and is now live.` },
  reject: { title: "Service rejected", body: (t, r) => `"${t}" was rejected.${r}` },
  request_changes: { title: "Changes requested", body: (t, r) => `Please update "${t}" and submit it again.${r}` },
  suspend: { title: "Service suspended", body: (t, r) => `"${t}" was suspended and is hidden from customers.${r}` },
  unpublish: { title: "Service unpublished", body: (t, r) => `"${t}" was taken offline.${r}` },
  reinstate: { title: "Service reinstated", body: (t) => `"${t}" is live again.` },
};

export const notifyServiceDecision = async (decision: string, providerId: string, serviceId: string, title: string, reason: string) => {
  const c = COPY[decision];
  if (!c) return;
  await notify({ userId: providerId, type: "SYSTEM", event: `service.${decision}`, title: c.title, body: c.body(title, reason ? ` ${reason}` : ""), href: `/provider/p_services/${serviceId}`, email: decision !== "reinstate" });
};

export const notifyServiceSubmitted = async (title: string) =>
  notifyAdmins("Services", { type: "SYSTEM", event: "service.submitted", title: "Service waiting for approval", body: `"${title}" was submitted for review.`, href: "/moderation" });
