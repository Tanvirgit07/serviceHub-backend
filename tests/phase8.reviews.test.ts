import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";
import { maskName } from "../src/modules/reviews/review.shared.js";
import { SETTING_DEFAULTS } from "../src/modules/platform/settings.schema.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;
let admin: Awaited<ReturnType<typeof createAdmin>>;
const uniq = () => Math.random().toString(36).slice(2, 8);
const db = async () => (await import("../src/config/prisma.js")).prisma;
const DAY = 86_400_000;

const setReviewSettings = async (patch: Record<string, unknown>) => assert.equal((await api.patch("/admin/settings/reviews", admin.token, patch)).status, 200);

before(async () => {
  if (skip) return;
  server = await startTestServer();
  api = apiClient(server.url);
  admin = await createAdmin("super_admin");
  await setReviewSettings(SETTING_DEFAULTS.reviews);
});
after(async () => {
  if (skip) return;
  await setReviewSettings(SETTING_DEFAULTS.reviews);
  await server.close();
  await disconnectDb();
});

/* ------------------------------------------ helpers ------------------------------------------ */
const makeWorld = async (o: { verified?: boolean; customerName?: string } = {}) => {
  const provider = await createAccount("PROVIDER", { name: `Prov ${uniq()}` });
  const biz = await api.put("/provider/business", provider.token, { businessName: `Biz ${uniq()}`, phone: "+880 1711-000000", address: "Road 5, Dhanmondi", city: "Dhaka" });
  assert.equal(biz.status, 200, biz.text);
  const businessId = biz.json.data.id as string;
  const prisma = await db();
  if (o.verified !== false) await prisma.businessProfile.update({ where: { id: businessId }, data: { status: "VERIFIED", verifiedAt: new Date() } });
  const service = await prisma.service.create({
    data: { providerId: provider.account.id, title: `Svc ${uniq()}`, description: "<p>A long enough description for the review tests.</p>", price: 50, duration: 60, status: "PUBLISHED" },
  });
  const customer = await createAccount("CUSTOMER", { name: o.customerName ?? `Cust ${uniq()}` });
  return { provider, businessId, service, customer };
};
type World = Awaited<ReturnType<typeof makeWorld>>;

/** an order row straight in the database */
const dbOrder = async (w: World, over: { status?: string; customerId?: string } = {}) => {
  const start = new Date(Date.now() - 2 * DAY);
  return (await db()).order.create({
    data: {
      customerId: over.customerId ?? w.customer.account.id, serviceId: w.service.id, providerId: w.provider.account.id, status: (over.status ?? "COMPLETED") as never,
      scheduledAt: start, endsAt: new Date(start.getTime() + 3_600_000), durationMinutes: 60, amount: 50, total: 55, completedAt: over.status && over.status !== "COMPLETED" ? null : new Date(),
    },
  });
};
const review = (orderId: string, token: string, body: Record<string, unknown> = { rating: 5, text: "Great job" }) => api.post(`/orders/${orderId}/review`, token, body);
/** completed order + a posted review, returns the review id */
const posted = async (w: World, body: Record<string, unknown> = { rating: 5, text: "Great job" }, customer = w.customer) => {
  const order = await dbOrder(w, { customerId: customer.account.id });
  const r = await review(order.id, customer.token, body);
  assert.equal(r.status, 201, r.text);
  return { id: r.json.data.id as string, order, res: r };
};
const aggregates = async (w: World) => {
  const prisma = await db();
  const [s, b] = await Promise.all([prisma.service.findUniqueOrThrow({ where: { id: w.service.id } }), prisma.businessProfile.findUniqueOrThrow({ where: { id: w.businessId } })]);
  return { service: { avg: Number(s.ratingAvg), count: s.ratingCount }, business: { avg: Number(b.ratingAvg), count: b.ratingCount } };
};
const pub = (w: World, query = "") => api.get(`/services/${w.service.id}/reviews${query}`);

/* ---------------------------------------------- tests ---------------------------------------------- */
test("reviews: full lifecycle — review, aggregates on service + business, reply, report, admin hide/show", { skip }, async () => {
  const w = await makeWorld({ customerName: "Anika Rahman" });
  const c2 = await createAccount("CUSTOMER", { name: "Bashir" });
  assert.deepEqual(await aggregates(w), { service: { avg: 0, count: 0 }, business: { avg: 0, count: 0 } });

  const first = await posted(w, { rating: 5, text: "  Great <b>job</b>!  " });
  assert.equal(first.res.json.data.text, "Great job!", "tags stripped, trimmed");
  assert.equal(first.res.json.data.status, "VISIBLE");
  assert.equal(first.res.json.data.canEdit, true);
  assert.equal(first.res.json.data.service.id, w.service.id);
  assert.equal(first.res.json.data.order.id, first.order.id);
  const second = await posted(w, { rating: 2 }, c2);
  assert.deepEqual(await aggregates(w), { service: { avg: 3.5, count: 2 }, business: { avg: 3.5, count: 2 } });

  // public list: masked names, no e-mail, no ids of people, summary + distribution
  const list = await pub(w);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.data.length, 2);
  assert.deepEqual(list.json.meta.summary, { ratingAvg: 3.5, ratingCount: 2, distribution: { 1: 0, 2: 1, 3: 0, 4: 0, 5: 1 } });
  const item = list.json.data.find((r: any) => r.id === first.id);
  assert.deepEqual(Object.keys(item).sort(), ["createdAt", "customer", "editedAt", "id", "rating", "reply", "service", "text"]);
  assert.deepEqual(Object.keys(item.customer).sort(), ["avatarUrl", "name"]);
  assert.equal(item.customer.name, "Anika R.");
  assert.equal(item.reply, null);
  assert.ok(!list.text.includes("@test.local"), "no e-mail address leaks");

  // provider side: list, reply (create + replace), report
  const pl = await api.get("/provider/reviews", w.provider.token);
  assert.equal(pl.status, 200, pl.text);
  assert.equal(pl.json.data.length, 2);
  assert.equal(pl.json.meta.summary.ratingCount, 2);
  assert.equal(pl.json.meta.counts.unreplied, 2);
  const rep = await api.post(`/reviews/${first.id}/reply`, w.provider.token, { text: "Thank you!" });
  assert.equal(rep.status, 200, rep.text);
  assert.equal(rep.json.data.reply.text, "Thank you!");
  assert.equal((await api.post(`/reviews/${first.id}/reply`, w.provider.token, { text: "Thanks a lot <i>again</i>" })).json.data.reply.text, "Thanks a lot again");
  assert.equal((await pub(w)).json.data.find((r: any) => r.id === first.id).reply.text, "Thanks a lot again");
  assert.equal((await api.get("/provider/reviews?replied=false", w.provider.token)).json.data.length, 1);
  assert.equal((await api.get("/provider/reviews?replied=true", w.provider.token)).json.meta.counts.replied, 1);

  const rp = await api.post(`/reviews/${second.id}/report`, w.provider.token, { reason: "This customer was never at the address" });
  assert.equal(rp.status, 201, rp.text);
  assert.equal(rp.json.data.report.status, "OPEN");
  assert.equal((await api.post(`/reviews/${second.id}/report`, w.provider.token, { reason: "again please" })).status, 409, "one open report per review per provider");
  assert.equal((await pub(w)).json.data.length, 2, "a report alone changes nothing publicly");

  // admin: the report is visible, hide drops the aggregates, show restores them
  const detail = await api.get(`/admin/reviews/${second.id}`, admin.token);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.data.openReports, 1);
  assert.equal(detail.json.data.reports[0].reporterId, w.provider.account.id);
  assert.equal(detail.json.data.reports[0].reporterName, w.provider.account.name);
  assert.equal(detail.json.data.order.number, (await (await db()).order.findUniqueOrThrow({ where: { id: second.order.id } })).number);
  assert.equal((await api.patch(`/admin/reviews/${second.id}/hide`, admin.token, { reason: "x" })).status, 400, "reason needs 3+ characters");
  const hid = await api.patch(`/admin/reviews/${second.id}/hide`, admin.token, { reason: "Not a real visit" });
  assert.equal(hid.status, 200, hid.text);
  assert.equal(hid.json.data.status, "HIDDEN");
  assert.equal(hid.json.data.reports[0].status, "ACTIONED", "hiding closes the open reports as actioned");
  assert.deepEqual(await aggregates(w), { service: { avg: 5, count: 1 }, business: { avg: 5, count: 1 } });
  assert.equal((await pub(w)).json.data.length, 1);
  assert.equal((await api.patch(`/admin/reviews/${second.id}/hide`, admin.token, { reason: "again" })).status, 409);
  assert.equal((await api.get("/provider/reviews?status=HIDDEN", w.provider.token)).json.data.length, 1, "the provider sees the outcome");
  assert.equal((await api.post(`/reviews/${second.id}/reply`, w.provider.token, { text: "Hello" })).status, 409, "no reply to a hidden review");
  assert.equal((await api.get("/me/reviews", c2.token)).json.data[0].status, "HIDDEN", "the author sees the status");

  const shown = await api.patch(`/admin/reviews/${second.id}/show`, admin.token, {});
  assert.equal(shown.status, 200, shown.text);
  assert.equal(shown.json.data.status, "VISIBLE");
  assert.deepEqual(await aggregates(w), { service: { avg: 3.5, count: 2 }, business: { avg: 3.5, count: 2 } });
  assert.equal((await api.patch(`/admin/reviews/${second.id}/show`, admin.token, {})).status, 409);

  // reply removal
  assert.equal((await api.del(`/reviews/${first.id}/reply`, w.provider.token)).status, 200);
  assert.equal((await api.del(`/reviews/${first.id}/reply`, w.provider.token)).status, 404);
  assert.equal((await pub(w)).json.data.find((r: any) => r.id === first.id).reply, null);

  // audit rows with before/after
  const prisma = await db();
  const hideLog = await prisma.auditLog.findFirstOrThrow({ where: { action: "review.hide", entityId: second.id } });
  assert.equal(hideLog.actorId, admin.account.id);
  assert.deepEqual((hideLog.before as any).status, "VISIBLE");
  assert.deepEqual((hideLog.after as any).status, "HIDDEN");
  assert.equal((hideLog.after as any).hiddenReason, "Not a real visit");
  const showLog = await prisma.auditLog.findFirstOrThrow({ where: { action: "review.show", entityId: second.id } });
  assert.equal((showLog.before as any).status, "HIDDEN");
  assert.equal((showLog.after as any).status, "VISIBLE");
  const viaApi = await api.get(`/admin/audit-logs?action=review.hide&entityId=${second.id}`, admin.token);
  assert.equal(viaApi.json.data.length, 1);
});

test("reviews: one review per order, only for completed orders, never for somebody else's order", { skip }, async () => {
  const w = await makeWorld();
  const other = await createAccount("CUSTOMER");

  for (const status of ["PENDING", "CONFIRMED", "IN_PROGRESS", "CANCELLED", "NO_SHOW"]) {
    const o = await dbOrder(w, { status });
    const r = await review(o.id, w.customer.token);
    assert.equal(r.status, 409, status);
    assert.match(r.json.message, /completed/i);
  }
  const done = await dbOrder(w);
  assert.equal((await review(done.id, other.token)).status, 404, "another customer's order looks like it does not exist");
  assert.equal((await review(crypto.randomUUID(), w.customer.token)).status, 404);
  assert.equal((await review(done.id, w.provider.token)).status, 403, "providers cannot review");
  assert.equal((await review(done.id, admin.token)).status, 403);
  assert.equal((await api.post(`/orders/${done.id}/review`, undefined, { rating: 5 })).status, 401);
  assert.equal((await review(done.id, w.customer.token)).status, 201);
  const again = await review(done.id, w.customer.token, { rating: 1 });
  assert.equal(again.status, 409);
  assert.match(again.json.message, /already/i);
  assert.equal((await aggregates(w)).service.count, 1);

  // two parallel requests for ONE order: exactly one 201, the aggregates count it once
  const w2 = await makeWorld();
  const racing = await dbOrder(w2);
  const results = await Promise.all(Array.from({ length: 4 }, () => review(racing.id, w2.customer.token, { rating: 4, text: "parallel" })));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409]);
  assert.deepEqual(await aggregates(w2), { service: { avg: 4, count: 1 }, business: { avg: 4, count: 1 } });

  // parallel reviews of DIFFERENT orders of one service must not lose an update
  const w3 = await makeWorld();
  const people = await Promise.all(Array.from({ length: 5 }, () => createAccount("CUSTOMER")));
  const orders = await Promise.all(people.map((p) => dbOrder(w3, { customerId: p.account.id })));
  const rs = await Promise.all(orders.map((o, i) => review(o.id, people[i]!.token, { rating: i + 1 })));
  assert.ok(rs.every((r) => r.status === 201), rs.map((r) => r.text).join());
  assert.deepEqual(await aggregates(w3), { service: { avg: 3, count: 5 }, business: { avg: 3, count: 5 } });
});

test("reviews: validation", { skip }, async () => {
  const w = await makeWorld();
  const o = await dbOrder(w);
  for (const body of [{ rating: 0 }, { rating: 6 }, { rating: 1.5 }, { rating: "5" }, {}, { rating: 5, text: "x".repeat(2001) }, { rating: 5, text: 5 }, { rating: 5, extra: true }, { rating: 5, customerId: w.customer.account.id }]) {
    assert.equal((await review(o.id, w.customer.token, body)).status, 400, JSON.stringify(body).slice(0, 60));
  }
  assert.equal((await review("not-a-uuid", w.customer.token)).status, 400);
  const ok = await review(o.id, w.customer.token, { rating: 4, text: "x".repeat(2000) });
  assert.equal(ok.status, 201, "exactly 2000 characters is fine");
  const { id } = ok.json.data;
  assert.equal((await api.patch(`/reviews/${id}`, w.customer.token, {})).status, 400);
  assert.equal((await api.patch(`/reviews/${id}`, w.customer.token, { rating: 7 })).status, 400);
  assert.equal((await api.patch(`/reviews/${id}`, w.customer.token, { rating: 3, orderId: "x" })).status, 400);
  assert.equal((await api.post(`/reviews/${id}/reply`, w.provider.token, { text: "" })).status, 400);
  assert.equal((await api.post(`/reviews/${id}/reply`, w.provider.token, { text: "x".repeat(1001) })).status, 400);
  assert.equal((await api.post(`/reviews/${id}/reply`, w.provider.token, { text: "ok", extra: 1 })).status, 400);
  assert.equal((await api.post(`/reviews/${id}/report`, w.provider.token, { reason: "no" })).status, 400);
  assert.equal((await api.post(`/reviews/${id}/report`, w.provider.token, {})).status, 400);
  for (const q of ["rating=0", "rating=6", "rating=abc", "sort=best", "page=0", "limit=abc", "x=1"]) assert.equal((await pub(w, `?${q}`)).status, 400, q);
  for (const q of ["status=FLAGGED", "rating=9", "replied=maybe", "serviceId=nope"]) assert.equal((await api.get(`/provider/reviews?${q}`, w.provider.token)).status, 400, q);
  for (const q of ["status=DELETED", "flagged=1", "sort=best", "providerId=x"]) assert.equal((await api.get(`/admin/reviews?${q}`, admin.token)).status, 400, q);
});

test("reviews: edit window, edits and soft delete keep the aggregates right", { skip }, async () => {
  const w = await makeWorld();
  const c2 = await createAccount("CUSTOMER");
  const a = await posted(w, { rating: 5, text: "First" });
  const b = await posted(w, { rating: 3, text: "Second" }, c2);
  assert.deepEqual((await aggregates(w)).service, { avg: 4, count: 2 });

  const edit = await api.patch(`/reviews/${a.id}`, w.customer.token, { rating: 1, text: "Changed my mind" });
  assert.equal(edit.status, 200, edit.text);
  assert.equal(edit.json.data.rating, 1);
  assert.ok(edit.json.data.editedAt);
  assert.deepEqual(await aggregates(w), { service: { avg: 2, count: 2 }, business: { avg: 2, count: 2 } });
  assert.equal((await api.patch(`/reviews/${a.id}`, c2.token, { rating: 5 })).status, 404, "IDOR: not the author");
  assert.equal((await api.del(`/reviews/${a.id}`, c2.token)).status, 404);
  assert.equal((await api.patch(`/reviews/${a.id}`, w.provider.token, { rating: 5 })).status, 403);

  // the window is a setting: shrink it and age the review
  await setReviewSettings({ editWindowDays: 2 });
  await (await db()).review.update({ where: { id: a.id }, data: { createdAt: new Date(Date.now() - 3 * DAY) } });
  const late = await api.patch(`/reviews/${a.id}`, w.customer.token, { rating: 5 });
  assert.equal(late.status, 403);
  assert.match(late.json.message, /2 days/);
  assert.equal((await api.del(`/reviews/${a.id}`, w.customer.token)).status, 403);
  const mine = await api.get("/me/reviews", w.customer.token);
  assert.equal(mine.json.data.find((r: any) => r.id === a.id).canEdit, false);
  assert.equal(mine.json.meta.editWindowDays, 2);
  // a younger one is still editable, and 0 closes the window for everybody
  assert.equal((await api.patch(`/reviews/${b.id}`, c2.token, { rating: 4 })).status, 200);
  await setReviewSettings({ editWindowDays: 0 });
  assert.equal((await api.patch(`/reviews/${b.id}`, c2.token, { rating: 5 })).status, 403);
  await setReviewSettings({ editWindowDays: 7 });

  // soft delete: gone publicly, aggregates drop, row stays, order stays "reviewed"
  assert.equal((await api.del(`/reviews/${b.id}`, c2.token)).status, 200);
  assert.deepEqual(await aggregates(w), { service: { avg: 1, count: 1 }, business: { avg: 1, count: 1 } });
  assert.equal((await pub(w)).json.data.length, 1);
  assert.equal((await api.del(`/reviews/${b.id}`, c2.token)).status, 404);
  assert.equal((await api.patch(`/reviews/${b.id}`, c2.token, { rating: 2 })).status, 404);
  assert.equal((await api.get("/me/reviews", c2.token)).json.data.length, 0);
  assert.equal((await api.get(`/admin/reviews/${b.id}`, admin.token)).json.data.deletedAt !== null, true);
  assert.ok(!(await api.get(`/admin/reviews?serviceId=${w.service.id}`, admin.token)).json.data.some((r: any) => r.id === b.id), "deleted reviews are not moderated");
  assert.equal((await api.patch(`/admin/reviews/${b.id}/hide`, admin.token, { reason: "whatever" })).status, 409);
  assert.equal((await review(b.order.id, c2.token)).status, 409, "a deleted review still uses up the order");
  assert.equal((await api.get("/me/reviews/pending", c2.token)).json.data.some((o: any) => o.orderId === b.order.id), false);
});

test("reviews: keyword hit is held back as FLAGGED, admin approves or hides it", { skip }, async () => {
  const w = await makeWorld();
  const c2 = await createAccount("CUSTOMER");
  const flagged = await posted(w, { rating: 1, text: "This is a SCAM, total fraud" });
  assert.equal(flagged.res.json.data.status, "FLAGGED");
  assert.ok(!JSON.stringify(flagged.res.json.data).includes("keyword"), "the author is not told which keyword fired");
  assert.deepEqual((await aggregates(w)).service, { avg: 0, count: 0 }, "flagged reviews are not counted");
  assert.equal((await pub(w)).json.data.length, 0);
  assert.equal((await api.get("/provider/reviews", w.provider.token)).json.data.length, 0, "undecided content is private");
  assert.equal((await api.post(`/reviews/${flagged.id}/reply`, w.provider.token, { text: "hello" })).status, 409, "no reply to a review that is not public");

  const queue = await api.get(`/admin/reviews?flagged=true&serviceId=${w.service.id}`, admin.token);
  assert.equal(queue.json.data.length, 1);
  assert.match(queue.json.data[0].flaggedReason, /scam/);
  assert.ok(queue.json.meta.counts.FLAGGED >= 1);
  assert.ok(queue.json.meta.settings.flaggedKeywords.includes("scam"), "the keyword list rides along for the dashboard panel");
  assert.equal(queue.json.meta.settings.autoFlag, true);

  const ok = await api.patch(`/admin/reviews/${flagged.id}/show`, admin.token, {});
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.data.status, "VISIBLE");
  assert.equal(ok.json.data.flaggedReason, null);
  assert.deepEqual(await aggregates(w), { service: { avg: 1, count: 1 }, business: { avg: 1, count: 1 } });
  assert.equal((await pub(w)).json.data.length, 1);

  // editing a clean review into a keyword hit pulls it out of the public list again
  const clean = await posted(w, { rating: 5, text: "Lovely" }, c2);
  assert.equal((await aggregates(w)).service.count, 2);
  const edited = await api.patch(`/reviews/${clean.id}`, c2.token, { text: "actually it was a scam" });
  assert.equal(edited.json.data.status, "FLAGGED");
  assert.deepEqual((await aggregates(w)).service, { avg: 1, count: 1 });
  assert.equal((await api.patch(`/admin/reviews/${clean.id}/hide`, admin.token, { reason: "Confirmed abuse" })).status, 200);
  assert.equal((await api.patch(`/reviews/${clean.id}`, c2.token, { text: "sorry about that" })).json.data.status, "HIDDEN", "an author edit never un-hides");

  // auto-flag off + custom keywords (settings group validation lives in the next test)
  await setReviewSettings({ autoFlag: false });
  assert.equal((await posted(w, { rating: 2, text: "scam fraud" }, await createAccount("CUSTOMER"))).res.json.data.status, "VISIBLE");
  await setReviewSettings({ autoFlag: true, flaggedKeywords: ["Rude  "] });
  assert.equal((await posted(w, { rating: 2, text: "so RUDE" }, await createAccount("CUSTOMER"))).res.json.data.status, "FLAGGED");
  assert.equal((await posted(w, { rating: 2, text: "scam is fine now" }, await createAccount("CUSTOMER"))).res.json.data.status, "VISIBLE");
  await setReviewSettings(SETTING_DEFAULTS.reviews);
});

test("reviews: settings group `reviews` — defaults, validation, permissions", { skip }, async () => {
  const all = await api.get("/admin/settings", admin.token);
  assert.equal(all.json.data.reviews.editWindowDays, 7);
  assert.ok(all.json.data.reviews.flaggedKeywords.length > 0);
  assert.equal(all.json.data.reviews.autoFlag, true);
  const res = await api.patch("/admin/settings/reviews", admin.token, { flaggedKeywords: ["  Spam ", "spam", "BAD word"] });
  assert.deepEqual(res.json.data.flaggedKeywords, ["spam", "bad word"], "trimmed, lower-cased, de-duplicated");
  for (const bad of [{ editWindowDays: -1 }, { editWindowDays: 1.5 }, { editWindowDays: 366 }, { flaggedKeywords: "spam" }, { flaggedKeywords: ["a"] }, { flaggedKeywords: [""] }, { flaggedKeywords: Array.from({ length: 101 }, (_, i) => `word${i}`) }, { autoFlag: "yes" }, { unknown: 1 }]) {
    assert.equal((await api.patch("/admin/settings/reviews", admin.token, bad)).status, 400, JSON.stringify(bad).slice(0, 50));
  }
  const moderator = await createAdmin("moderator"); // Reviews yes, Settings no
  assert.equal((await api.patch("/admin/settings/reviews", moderator.token, { autoFlag: false })).status, 403);
  assert.equal((await api.get("/admin/reviews", moderator.token)).json.meta.settings.autoFlag, true, "…but the review list still carries the keywords");
  await setReviewSettings(SETTING_DEFAULTS.reviews);
});

test("reviews: public lists only show VISIBLE reviews of public services and verified businesses", { skip }, async () => {
  const w = await makeWorld({ customerName: "Jamal" });
  const names = ["Tania Rahman", "Mahmud Alam", "Sumaiya Akter Lima"];
  const custs = await Promise.all(names.map((name) => createAccount("CUSTOMER", { name })));
  const ids: string[] = [];
  for (const [i, c] of custs.entries()) ids.push((await posted(w, { rating: [5, 4, 4][i]!, text: `Review ${i}` }, c)).id);
  const solo = await posted(w, { rating: 1, text: "Review 3" }); // Jamal: single name
  const flagged = await posted(w, { rating: 2, text: "a scam" }, await createAccount("CUSTOMER"));
  const hidden = await posted(w, { rating: 3, text: "to be hidden" }, await createAccount("CUSTOMER"));
  const goner = await createAccount("CUSTOMER", { name: "Gone Soon" });
  const deleted = await posted(w, { rating: 3, text: "to be deleted" }, goner);
  assert.equal((await api.patch(`/admin/reviews/${hidden.id}/hide`, admin.token, { reason: "Off topic" })).status, 200);
  assert.equal((await api.del(`/reviews/${deleted.id}`, goner.token)).status, 200);
  const prisma = await db();

  const list = await pub(w, "?limit=100");
  assert.equal(list.json.data.length, 4);
  const shown = new Set(list.json.data.map((r: any) => r.id));
  for (const id of [...ids, solo.id]) assert.ok(shown.has(id));
  for (const id of [flagged.id, hidden.id, deleted.id]) assert.ok(!shown.has(id));
  // the live summary (distribution math): 5,4,4,1
  assert.deepEqual(list.json.meta.summary, { ratingAvg: 3.5, ratingCount: 4, distribution: { 1: 1, 2: 0, 3: 0, 4: 2, 5: 1 } });
  assert.deepEqual(list.json.data.map((r: any) => r.customer.name).sort(), ["Jamal", "Mahmud A.", "Sumaiya L.", "Tania R."]);
  assert.deepEqual(await aggregates(w), { service: { avg: 3.5, count: 4 }, business: { avg: 3.5, count: 4 } });

  // filters, sorts, paging; summary ignores the rating filter, meta.total honours it
  const four = await pub(w, "?rating=4");
  assert.equal(four.json.data.length, 2);
  assert.equal(four.json.meta.total, 2);
  assert.equal(four.json.meta.summary.ratingCount, 4);
  assert.deepEqual((await pub(w, "?sort=highest")).json.data.map((r: any) => r.rating), [5, 4, 4, 1]);
  assert.deepEqual((await pub(w, "?sort=lowest")).json.data.map((r: any) => r.rating), [1, 4, 4, 5]);
  assert.equal((await pub(w, "?sort=newest")).json.data[0].id, solo.id);
  const p1 = await pub(w, "?limit=3&page=1");
  const p2 = await pub(w, "?limit=3&page=2");
  assert.equal(p1.json.data.length, 3);
  assert.equal(p2.json.data.length, 1);
  assert.equal(p1.json.meta.totalPages, 2);
  assert.equal((await pub(w, "?rating=2")).json.data.length, 0, "the flagged 2-star never shows");

  // provider endpoint resolves business id and account id the same way
  for (const id of [w.businessId, w.provider.account.id]) {
    const r = await api.get(`/providers/${id}/reviews?limit=100`, undefined);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.data.length, 4);
    assert.equal(r.json.meta.summary.ratingCount, 4);
    assert.equal(r.json.data[0].service.id, w.service.id);
  }
  assert.equal((await api.get(`/providers/${crypto.randomUUID()}/reviews`)).status, 404);
  assert.equal((await api.get(`/services/${crypto.randomUUID()}/reviews`)).status, 404);

  // the public profile / catalogue / provider card carry the real numbers
  const profile = await api.get(`/providers/${w.businessId}`);
  assert.equal(profile.json.data.ratingAvg, 3.5);
  assert.equal(profile.json.data.ratingCount, 4);
  const detail = await api.get(`/services/${w.service.id}`);
  assert.equal(detail.json.data.ratingAvg, 3.5);
  assert.equal(detail.json.data.ratingCount, 4);
  assert.equal(detail.json.data.provider.ratingAvg, 3.5);
  assert.equal(detail.json.data.providerCard.ratingCount, 4);
  const cat = await api.get(`/services?providerId=${w.businessId}&sort=rating`);
  assert.equal(cat.json.data[0].ratingAvg, 3.5);
  assert.equal(cat.json.data[0].provider.ratingCount, 4);

  // unpublished service, suspended business: everything disappears at once, and comes back
  await prisma.service.update({ where: { id: w.service.id }, data: { status: "SUSPENDED" } });
  assert.equal((await pub(w)).status, 404);
  assert.equal((await api.get(`/providers/${w.businessId}/reviews`)).json.data.length, 0);
  await prisma.service.update({ where: { id: w.service.id }, data: { status: "PUBLISHED" } });
  assert.equal((await pub(w)).json.data.length, 4);
  await prisma.businessProfile.update({ where: { id: w.businessId }, data: { status: "SUSPENDED" } });
  assert.equal((await pub(w)).status, 404);
  assert.equal((await api.get(`/providers/${w.businessId}/reviews`)).status, 404);
  await prisma.businessProfile.update({ where: { id: w.businessId }, data: { status: "VERIFIED" } });
  assert.equal((await pub(w)).json.data.length, 4);

  // an unverified business has no public reviews at all
  const u = await makeWorld({ verified: false });
  await posted(u, { rating: 5, text: "fine" });
  assert.equal((await pub(u)).status, 404);
  assert.equal((await api.get(`/providers/${u.businessId}/reviews`)).status, 404);
});

test("reviews: customer lists — my reviews and orders still waiting for one", { skip }, async () => {
  const w = await makeWorld();
  const reviewed = await posted(w, { rating: 4, text: "Nice" });
  const waiting = await dbOrder(w);
  await dbOrder(w, { status: "CONFIRMED" });
  await api.post(`/reviews/${reviewed.id}/reply`, w.provider.token, { text: "Thanks" });

  const mine = await api.get("/me/reviews", w.customer.token);
  assert.equal(mine.status, 200, mine.text);
  assert.equal(mine.json.data.length, 1);
  const r = mine.json.data[0];
  assert.deepEqual(Object.keys(r).sort(), ["canEdit", "createdAt", "editableUntil", "editedAt", "id", "order", "provider", "rating", "reply", "service", "status", "text"]);
  assert.equal(r.service.title, w.service.title);
  assert.equal(r.provider.businessId, w.businessId);
  assert.equal(r.reply.text, "Thanks");
  assert.equal(r.order.id, reviewed.order.id);
  assert.ok(new Date(r.editableUntil).getTime() > Date.now());

  const pending = await api.get("/me/reviews/pending", w.customer.token);
  assert.equal(pending.status, 200, pending.text);
  assert.deepEqual(pending.json.data.map((o: any) => o.orderId), [waiting.id], "completed and not reviewed only");
  assert.deepEqual(Object.keys(pending.json.data[0]).sort(), ["completedAt", "number", "orderId", "provider", "service"]);
  assert.equal(pending.json.meta.total, 1);
  assert.equal((await review(waiting.id, w.customer.token, { rating: 5 })).status, 201);
  assert.equal((await api.get("/me/reviews/pending", w.customer.token)).json.data.length, 0);
  assert.equal((await api.get("/me/reviews?limit=1", w.customer.token)).json.meta.totalPages, 2);
  assert.equal((await api.get("/me/reviews", w.provider.token)).status, 403);
  assert.equal((await api.get("/me/reviews/pending")).status, 401);
});

test("reviews: provider list filters, summary and IDOR", { skip }, async () => {
  const w = await makeWorld();
  const intruder = await makeWorld();
  const a = await posted(w, { rating: 5, text: "Excellent plumbing" });
  const b = await posted(w, { rating: 2, text: "Late arrival" }, await createAccount("CUSTOMER", { name: "Rafiq Hasan" }));
  await api.post(`/reviews/${a.id}/reply`, w.provider.token, { text: "Thanks!" });

  const all = await api.get("/provider/reviews", w.provider.token);
  assert.equal(all.json.data.length, 2);
  assert.deepEqual(all.json.meta.summary, { ratingAvg: 3.5, ratingCount: 2, distribution: { 1: 0, 2: 1, 3: 0, 4: 0, 5: 1 }, responseRate: 50, positivePercent: 50 });
  assert.deepEqual(all.json.meta.counts, { visible: 2, hidden: 0, replied: 1, unreplied: 1, openReports: 0 });
  const row = all.json.data.find((r: any) => r.id === b.id);
  assert.equal(row.customer.name, "Rafiq Hasan");
  assert.ok(row.order.number.startsWith("ORD-"));
  assert.ok(!JSON.stringify(all.json.data).includes("@test.local"));
  assert.equal((await api.get("/provider/reviews?rating=2", w.provider.token)).json.data[0].id, b.id);
  assert.equal((await api.get("/provider/reviews?search=plumbing", w.provider.token)).json.data[0].id, a.id);
  assert.equal((await api.get("/provider/reviews?search=rafiq", w.provider.token)).json.data[0].id, b.id);
  assert.equal((await api.get(`/provider/reviews?serviceId=${crypto.randomUUID()}`, w.provider.token)).json.data.length, 0);
  assert.equal((await api.get("/provider/reviews?status=HIDDEN", w.provider.token)).json.data.length, 0);

  // another provider sees nothing of it and cannot reply / report / delete the reply (404, not 403: no existence leak)
  assert.equal((await api.get("/provider/reviews", intruder.provider.token)).json.data.length, 0);
  assert.equal((await api.post(`/reviews/${a.id}/reply`, intruder.provider.token, { text: "mine now" })).status, 404);
  assert.equal((await api.post(`/reviews/${a.id}/report`, intruder.provider.token, { reason: "not mine to report" })).status, 404);
  assert.equal((await api.del(`/reviews/${a.id}/reply`, intruder.provider.token)).status, 404);
  assert.equal((await api.post(`/reviews/${crypto.randomUUID()}/reply`, w.provider.token, { text: "hi there" })).status, 404);
  assert.equal((await pub(w)).json.data.find((r: any) => r.id === a.id).reply.text, "Thanks!");

  // role checks
  assert.equal((await api.get("/provider/reviews", w.customer.token)).status, 403);
  assert.equal((await api.get("/provider/reviews")).status, 401);
  assert.equal((await api.post(`/reviews/${a.id}/reply`, w.customer.token, { text: "hello" })).status, 403);
  assert.equal((await api.post(`/reviews/${a.id}/report`, w.customer.token, { reason: "hello there" })).status, 403);
  assert.equal((await api.post(`/reviews/${a.id}/reply`, admin.token, { text: "hello" })).status, 403);
  assert.equal((await api.post(`/reviews/${a.id}/reply`, undefined, { text: "hello" })).status, 401);
  assert.equal((await api.patch(`/reviews/${a.id}`, w.provider.token, { rating: 1 })).status, 403);

  // concurrent identical reports: one wins
  const reports = await Promise.all([1, 2, 3].map(() => api.post(`/reviews/${b.id}/report`, w.provider.token, { reason: "Not my customer" })));
  assert.deepEqual(reports.map((r) => r.status).sort(), [201, 409, 409]);
  assert.equal((await api.get("/provider/reviews", w.provider.token)).json.meta.counts.openReports, 1);
});

test("reviews: admin list, filters, detail, dismiss-report, RBAC and audit", { skip }, async () => {
  const w = await makeWorld();
  const c2 = await createAccount("CUSTOMER", { name: "Nadia Islam" });
  const a = await posted(w, { rating: 5, text: "Wonderful work" }, c2);
  const b = await posted(w, { rating: 2, text: "Not great" });
  assert.equal((await api.post(`/reviews/${b.id}/report`, w.provider.token, { reason: "Customer never booked this" })).status, 201);

  const support = await createAdmin("support"); // Reviews view + edit, no approve
  const moderator = await createAdmin("moderator");
  const finance = await createAdmin("finance"); // no Reviews
  for (const p of ["/admin/reviews", `/admin/reviews/${a.id}`]) {
    assert.equal((await api.get(p)).status, 401);
    assert.equal((await api.get(p, w.customer.token)).status, 403);
    assert.equal((await api.get(p, w.provider.token)).status, 403);
    assert.equal((await api.get(p, finance.token)).status, 403);
    assert.equal((await api.get(p, support.token)).status, 200);
    assert.equal((await api.get(p, moderator.token)).status, 200);
  }
  assert.equal((await api.patch(`/admin/reviews/${a.id}/hide`, finance.token, { reason: "nope" })).status, 403);
  assert.equal((await api.patch(`/admin/reviews/${a.id}/hide`, w.customer.token, { reason: "nope" })).status, 403);

  // list filters (scoped by serviceId so other test files' rows never interfere)
  const scoped = (q = "") => api.get(`/admin/reviews?serviceId=${w.service.id}${q}`, admin.token);
  const base = await scoped();
  assert.equal(base.json.data.length, 2);
  const it = base.json.data.find((r: any) => r.id === b.id);
  assert.equal(it.openReports, 1);
  assert.equal(it.reportedReason, "Customer never booked this");
  assert.ok(it.customer.email.endsWith("@test.local"), "admins do see the e-mail");
  assert.equal(it.provider.businessId, w.businessId);
  assert.equal(it.service.id, w.service.id);
  assert.equal((await scoped("&reported=true")).json.data.map((r: any) => r.id).join(), b.id);
  assert.equal((await scoped("&reported=false")).json.data.map((r: any) => r.id).join(), a.id);
  assert.equal((await scoped("&rating=5")).json.data[0].id, a.id);
  assert.equal((await scoped("&search=wonderful")).json.data[0].id, a.id);
  assert.equal((await scoped("&search=nadia")).json.data[0].id, a.id);
  assert.equal((await scoped("&status=HIDDEN")).json.data.length, 0);
  assert.equal((await scoped("&flagged=false")).json.data.length, 2);
  assert.deepEqual((await scoped("&sort=lowest")).json.data.map((r: any) => r.rating), [2, 5]);
  assert.deepEqual((await scoped("&sort=highest")).json.data.map((r: any) => r.rating), [5, 2]);
  assert.equal((await api.get(`/admin/reviews?providerId=${w.provider.account.id}`, admin.token)).json.data.length, 2);
  assert.equal((await api.get(`/admin/reviews?providerId=${w.businessId}`, admin.token)).json.data.length, 2);
  assert.equal((await scoped("&limit=1&page=2")).json.data.length, 1);
  const counts = base.json.meta.counts;
  assert.ok(counts.all >= 2 && counts.VISIBLE >= 2 && counts.openReports >= 1);
  assert.equal(counts.all, counts.VISIBLE + counts.HIDDEN + counts.FLAGGED);
  assert.ok(base.json.meta.summary.ratingCount >= 2);

  // dismiss: the review stays as it was
  assert.equal((await api.patch(`/admin/reviews/${a.id}/dismiss-report`, admin.token, {})).status, 409, "nothing to dismiss");
  assert.equal((await api.patch(`/admin/reviews/${b.id}/dismiss-report`, w.customer.token, {})).status, 403);
  assert.equal((await api.patch(`/admin/reviews/${b.id}/dismiss-report`, admin.token, { note: "x".repeat(501) })).status, 400);
  const dis = await api.patch(`/admin/reviews/${b.id}/dismiss-report`, support.token, { note: "Order is genuine" });
  assert.equal(dis.status, 200, dis.text);
  assert.equal(dis.json.data.status, "VISIBLE");
  assert.equal(dis.json.data.openReports, 0);
  assert.equal(dis.json.data.reports[0].status, "DISMISSED");
  assert.equal(dis.json.data.reports[0].decisionNote, "Order is genuine");
  assert.equal(dis.json.data.reports[0].decidedBy, support.account.id);
  assert.equal(dis.json.data.reportedReason, null);
  assert.deepEqual(await aggregates(w), { service: { avg: 3.5, count: 2 }, business: { avg: 3.5, count: 2 } });
  assert.equal((await api.patch(`/admin/reviews/${b.id}/dismiss-report`, admin.token, {})).status, 409);
  const again = await api.post(`/reviews/${b.id}/report`, w.provider.token, { reason: "Second report, new evidence" });
  assert.equal(again.status, 201, "a new report is allowed once the previous one was decided");

  // permissions: support may hide (edit) but not publish (approve); moderator may do both
  assert.equal((await api.patch(`/admin/reviews/${b.id}/hide`, support.token, { reason: "Support hid it" })).status, 200);
  assert.equal((await api.patch(`/admin/reviews/${b.id}/show`, support.token, {})).status, 403);
  assert.equal((await api.patch(`/admin/reviews/${b.id}/show`, moderator.token, {})).status, 200);
  assert.equal((await api.patch(`/admin/reviews/${crypto.randomUUID()}/hide`, admin.token, { reason: "ghost" })).status, 404);
  assert.equal((await api.patch(`/admin/reviews/${crypto.randomUUID()}/show`, admin.token, {})).status, 404);
  assert.equal((await api.get(`/admin/reviews/${crypto.randomUUID()}`, admin.token)).status, 404);
  assert.equal((await api.get("/admin/reviews/not-a-uuid", admin.token)).status, 400);

  // every mutation left an audit row with before/after, attributed to the right admin
  const prisma = await db();
  const rows = await prisma.auditLog.findMany({ where: { entityId: b.id, entityType: "Review" }, orderBy: { createdAt: "asc" } });
  assert.deepEqual(rows.map((r) => r.action), ["review.dismiss_report", "review.hide", "review.show"]);
  assert.deepEqual(rows.map((r) => r.actorId), [support.account.id, support.account.id, moderator.account.id]);
  assert.deepEqual(rows[0]!.before, { openReports: 1 });
  assert.deepEqual(rows[0]!.after, { openReports: 0 });
  assert.equal((rows[1]!.before as any).status, "VISIBLE");
  assert.equal((rows[1]!.after as any).hiddenReason, "Support hid it");
  assert.equal((rows[2]!.after as any).status, "VISIBLE");
});

test("reviews: name masking", () => {
  assert.equal(maskName("Anika Rahman"), "Anika R.");
  assert.equal(maskName("  jamal   uddin  khan "), "jamal K.");
  assert.equal(maskName("Sumaiya"), "Sumaiya");
  assert.equal(maskName("someone@example.com"), "ServiceHub customer");
  assert.equal(maskName("   "), "ServiceHub customer");
});
