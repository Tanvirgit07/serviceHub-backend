import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;
let admin: Awaited<ReturnType<typeof createAdmin>>;
const uniq = () => Math.random().toString(36).slice(2, 8);
const db = async () => (await import("../src/config/prisma.js")).prisma;
const DAY = 86_400_000;

before(async () => {
  if (skip) return;
  server = await startTestServer();
  api = apiClient(server.url);
  admin = await createAdmin("super_admin");
});
after(async () => {
  if (skip) return;
  await server.close();
  await disconnectDb();
});

const makeWorld = async (o: { verified?: boolean } = {}) => {
  const provider = await createAccount("PROVIDER", { name: `Prov ${uniq()}` });
  const biz = await api.put("/provider/business", provider.token, { businessName: `Biz ${uniq()}`, phone: "+880 1711-000000", address: "Road 5, Dhanmondi", city: "Dhaka" });
  assert.equal(biz.status, 200, biz.text);
  const prisma = await db();
  if (o.verified !== false) await prisma.businessProfile.update({ where: { id: biz.json.data.id }, data: { status: "VERIFIED", verifiedAt: new Date() } });
  const service = await prisma.service.create({ data: { providerId: provider.account.id, title: `Svc ${uniq()}`, description: "<p>A long enough description.</p>", price: 50, duration: 60, status: "PUBLISHED" } });
  const customer = await createAccount("CUSTOMER", { name: `Cust ${uniq()}` });
  return { provider, businessId: biz.json.data.id as string, service, customer };
};
type World = Awaited<ReturnType<typeof makeWorld>>;
const dbOrder = async (w: World, status = "COMPLETED") => {
  const start = new Date(Date.now() - 2 * DAY);
  return (await db()).order.create({
    data: { customerId: w.customer.account.id, serviceId: w.service.id, providerId: w.provider.account.id, status: status as never, scheduledAt: start, endsAt: new Date(start.getTime() + 3_600_000), durationMinutes: 60, amount: 50, total: 55, completedAt: new Date() },
  });
};
const inbox = async (token: string, q = "") => (await api.get(`/me/notifications${q}`, token)).json;

/* ------------------------------------------------------------------ notifications ------------------------------------------------------------------ */
test("notifications: an order booking notifies both sides, and read / read-all / delete work", { skip }, async () => {
  const w = await makeWorld();
  // book through the real API so the order hook fires
  const order = await dbOrder(w, "PENDING");
  const prisma = await db();
  const { notifyOrderEvent } = await import("../src/modules/orders/order.notify.js");
  const event = await prisma.orderEvent.create({ data: { orderId: order.id, actorId: w.customer.account.id, actorName: "Cust", actorRole: "CUSTOMER", type: "created", title: "Booking placed", toStatus: "PENDING" } });
  await notifyOrderEvent(order, event);

  const prov = await inbox(w.provider.token);
  assert.equal(prov.data.length, 1);
  assert.equal(prov.data[0].title, "New booking request");
  assert.equal(prov.data[0].type, "BOOKING");
  assert.equal(prov.data[0].href, `/provider/p_orders/${order.id}`);
  assert.equal(prov.data[0].read, false);
  assert.equal(prov.meta.unread, 1);
  const cust = await inbox(w.customer.token);
  assert.equal(cust.data[0].title, "Booking placed");

  // a second event: the provider confirms → only the customer hears about it
  const confirmed = await prisma.orderEvent.create({ data: { orderId: order.id, actorId: w.provider.account.id, actorName: "P", actorRole: "PROVIDER", type: "confirmed", title: "Confirmed" } });
  await notifyOrderEvent(order, confirmed);
  assert.equal((await inbox(w.provider.token)).data.length, 1, "the actor is not told about their own action");
  assert.equal((await inbox(w.customer.token)).data.length, 2);

  // internal events are never announced
  const internal = await prisma.orderEvent.create({ data: { orderId: order.id, actorName: "Admin", actorRole: "ADMIN", type: "admin_note", title: "Note", internal: true } });
  await notifyOrderEvent(order, internal);
  assert.equal((await inbox(w.customer.token)).data.length, 2);

  // read one
  const id = cust.data[0].id as string;
  const r1 = await api.patch(`/me/notifications/${id}/read`, w.customer.token);
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.json.data.unread, 1);
  assert.equal((await inbox(w.customer.token, "?unread=true")).data.length, 1);
  // read all
  assert.equal((await api.patch("/me/notifications/read-all", w.customer.token)).json.data.unread, 0);
  assert.equal((await api.get("/me/notifications/unread-count", w.customer.token)).json.data.notifications, 0);
  // delete
  assert.equal((await api.del(`/me/notifications/${id}`, w.customer.token)).status, 200);
  assert.equal((await inbox(w.customer.token)).data.length, 1);
  assert.equal((await api.del(`/me/notifications/${id}`, w.customer.token)).status, 404, "already gone");
});

test("notifications: IDOR — nobody can read, mark or delete somebody else's notification", { skip }, async () => {
  const a = await createAccount("CUSTOMER");
  const b = await createAccount("CUSTOMER");
  const { notify } = await import("../src/modules/notifications/notify.js");
  await notify({ userId: a.account.id, type: "SYSTEM", title: "Private to A", body: "secret" });
  const id = (await inbox(a.token)).data[0].id as string;
  assert.equal((await inbox(b.token)).data.length, 0);
  assert.equal((await api.patch(`/me/notifications/${id}/read`, b.token)).status, 404);
  assert.equal((await api.del(`/me/notifications/${id}`, b.token)).status, 404);
  assert.equal((await inbox(a.token)).data.length, 1, "still there for the owner");
  assert.equal((await api.get("/me/notifications")).status, 401);
  assert.equal((await api.get("/me/notifications?type=NOPE", a.token)).status, 400);
});

test("notifications: preferences silence a category, SYSTEM always arrives; e-mail only when wanted", { skip }, async () => {
  const user = await createAccount("CUSTOMER", { email: `pref.${uniq()}@test.local` });
  const prisma = await db();
    const { notify } = await import("../src/modules/notifications/notify.js");

  assert.equal((await api.patch("/me/preferences", user.token, { notifications: { booking: false } })).status, 200);
  await notify({ userId: user.account.id, type: "BOOKING", title: "muted", email: true });
  assert.equal((await inbox(user.token)).data.length, 0, "booking switched off");
  await notify({ userId: user.account.id, type: "SYSTEM", title: "important" });
  assert.equal((await inbox(user.token)).data.length, 1, "system messages always arrive");

  // e-mail is on by default
  await notify({ userId: user.account.id, type: "PAYMENT", title: "paid", email: true });
  let queued = await prisma.outbox.findMany({ where: { userId: user.account.id } });
  assert.deepEqual(queued.map((q) => q.channel).sort(), ["EMAIL"]);
  assert.equal(queued[0]!.to, user.account.email);
  // e-mail switched off in preferences → nothing more is queued
  await api.patch("/me/preferences", user.token, { notifications: { email: false } });
  await notify({ userId: user.account.id, type: "PAYMENT", title: "paid again", email: true });
  queued = await prisma.outbox.findMany({ where: { userId: user.account.id }, orderBy: { createdAt: "asc" } });
  assert.deepEqual(queued.map((q) => q.channel), ["EMAIL"]);

  // inactive accounts get nothing
  const gone = await createAccount("CUSTOMER", { status: "SUSPENDED" });
  await notify({ userId: gone.account.id, type: "SYSTEM", title: "x" });
  assert.equal(await prisma.notification.count({ where: { userId: gone.account.id } }), 0);
});

test("notifications: review events reach the right people", { skip }, async () => {
  const w = await makeWorld();
  const order = await dbOrder(w);
  const posted = await api.post(`/orders/${order.id}/review`, w.customer.token, { rating: 1, text: "Not good" });
  assert.equal(posted.status, 201, posted.text);
  const reviewId = posted.json.data.id as string;
  const p1 = await inbox(w.provider.token);
  assert.equal(p1.data[0].title, "New 1★ review");
  assert.equal(p1.data[0].type, "REVIEW");

  assert.equal((await api.post(`/reviews/${reviewId}/reply`, w.provider.token, { text: "Sorry to hear that" })).status, 200);
  assert.equal((await inbox(w.customer.token)).data[0].title, "The provider replied to your review");
  // a report reaches admins with Reviews → view
  assert.equal((await api.post(`/reviews/${reviewId}/report`, w.provider.token, { reason: "Not a real customer" })).status, 201);
  const adminInbox = await inbox(admin.token, "?type=REVIEW");
  assert.ok(adminInbox.data.some((n: any) => n.title === "Review reported"));
  // hiding it tells the customer — without the moderator's reason
  assert.equal((await api.patch(`/admin/reviews/${reviewId}/hide`, admin.token, { reason: "Internal: abusive language" })).status, 200);
  const hidden = (await inbox(w.customer.token)).data.find((n: any) => n.title === "Your review was removed");
  assert.ok(hidden);
  assert.ok(!JSON.stringify(hidden).includes("abusive"));
});

test("notifications: business verification and service moderation notify the provider (and the queue notifies admins)", { skip }, async () => {
  const prisma = await db();
  const addDoc = (businessId: string) => prisma.businessDocument.create({ data: { businessId, type: "TRADE_LICENSE", fileUrl: "https://example.test/x.pdf", publicId: `t/${uniq()}`, fileName: "x.pdf", size: 10 } });

  const ok = await makeWorld({ verified: false });
  await addDoc(ok.businessId);
  assert.equal((await api.post(`/admin/businesses/${ok.businessId}/verify`, admin.token, {})).status, 200);
  assert.ok((await inbox(ok.provider.token)).data.some((n: any) => n.title === "Business verified" && n.href === "/provider/p_profile"));

  const bad = await makeWorld({ verified: false });
  assert.equal((await api.post(`/admin/businesses/${bad.businessId}/reject`, admin.token, { note: "Trade licence is blurry" })).status, 200);
  const rejected = (await inbox(bad.provider.token)).data.find((n: any) => n.title === "Verification rejected");
  assert.ok(rejected && rejected.body.includes("blurry"));

  // a service on a verified business: approve → provider hears; request changes → provider hears with the reason
  const svc = await prisma.service.create({ data: { providerId: ok.provider.account.id, title: "Deep cleaning", description: "<p>A long enough description.</p>", price: 40, status: "PENDING_APPROVAL" } });
  assert.equal((await api.post(`/admin/services/${svc.id}/approve`, admin.token, {})).status, 200);
  assert.ok((await inbox(ok.provider.token)).data.some((n: any) => n.title === "Service published" && n.href === `/provider/p_services/${svc.id}`));
  const svc2 = await prisma.service.create({ data: { providerId: ok.provider.account.id, title: "Painting", description: "<p>A long enough description.</p>", price: 40, status: "PENDING_APPROVAL" } });
  assert.equal((await api.post(`/admin/services/${svc2.id}/request-changes`, admin.token, { reason: "Add real photos" })).status, 200);
  assert.ok((await inbox(ok.provider.token)).data.some((n: any) => n.title === "Changes requested" && n.body.includes("Add real photos")));
  // nobody else is told
  assert.equal((await inbox(bad.provider.token)).data.some((n: any) => n.title.startsWith("Service")), false);
});

/* ------------------------------------------------------------------ messages ------------------------------------------------------------------ */
test("messages: start, send, unread counters, read receipts and one bell entry per burst", { skip }, async () => {
  const w = await makeWorld();
  const start = await api.post("/conversations", w.customer.token, { participantId: w.provider.account.id });
  assert.equal(start.status, 201, start.text);
  const id = start.json.data.id as string;
  assert.equal(start.json.data.with.id, w.provider.account.id);
  // starting again (by business id) returns the same thread
  const again = await api.post("/conversations", w.customer.token, { participantId: w.businessId, message: "Hello <b>there</b>" });
  assert.equal(again.status, 201, again.text);
  assert.equal(again.json.data.id, id);
  assert.equal(again.json.data.lastMessage.preview, "Hello there", "tags stripped");

  const s2 = await api.post(`/conversations/${id}/messages`, w.customer.token, { body: "Are you free Friday?" });
  assert.equal(s2.status, 201, s2.text);
  const provList = await api.get("/conversations", w.provider.token);
  assert.equal(provList.json.data[0].unread, 2);
  assert.equal(provList.json.meta.unread, 2);
  assert.equal(provList.json.data[0].with.id, w.customer.account.id);
  const bell = (await inbox(w.provider.token)).data.filter((n: any) => n.type === "MESSAGE");
  assert.equal(bell.length, 1, "two messages in a row = one bell entry");
  assert.equal((await api.get("/me/notifications/unread-count", w.provider.token)).json.data.messages, 2);

  // provider answers (allowed: they share the thread) and reads
  assert.equal((await api.post(`/conversations/${id}/messages`, w.provider.token, { body: "Yes, 10am works" })).status, 201);
  const read = await api.patch(`/conversations/${id}/read`, w.provider.token);
  assert.equal(read.status, 200);
  assert.equal(read.json.data.unread, 0);
  const msgs = await api.get(`/conversations/${id}/messages`, w.customer.token);
  assert.deepEqual(msgs.json.data.map((m: any) => m.body), ["Hello there", "Are you free Friday?", "Yes, 10am works"]);
  assert.equal(msgs.json.data[0].read, true, "the provider read the customer's messages");
  assert.equal(msgs.json.data[2].read, false, "customer has not read the answer yet");
  assert.equal((await api.get("/conversations", w.customer.token)).json.data[0].unread, 1);
  // paging backwards
  const page = await api.get(`/conversations/${id}/messages?limit=2`, w.customer.token);
  assert.equal(page.json.data.length, 2);
  assert.equal(page.json.meta.hasMore, true);
  const older = await api.get(`/conversations/${id}/messages?limit=2&before=${encodeURIComponent(page.json.data[0].createdAt)}`, w.customer.token);
  assert.deepEqual(older.json.data.map((m: any) => m.body), ["Hello there"]);
});

test("messages: rules — verified providers only, no cold provider messages, IDOR, validation", { skip }, async () => {
  const w = await makeWorld();
  const hidden = await makeWorld({ verified: false });
  assert.equal((await api.post("/conversations", w.customer.token, { participantId: hidden.provider.account.id })).status, 404, "unverified business");
  assert.equal((await api.post("/conversations", w.customer.token, { participantId: w.customer.account.id })).status, 404);
  // a provider can't start a chat with a customer they never served
  assert.equal((await api.post("/conversations", w.provider.token, { participantId: w.customer.account.id })).status, 404);
  await dbOrder(w);
  const ok = await api.post("/conversations", w.provider.token, { participantId: w.customer.account.id, message: "Thanks for booking!" });
  assert.equal(ok.status, 201, ok.text);
  const id = ok.json.data.id as string;
  assert.equal((await inbox(w.customer.token)).data.filter((n: any) => n.type === "MESSAGE").length, 1);

  // an order id from a different pair is refused
  const other = await makeWorld();
  const foreign = await dbOrder(other);
  assert.equal((await api.post("/conversations", w.customer.token, { participantId: w.provider.account.id, orderId: foreign.id })).status, 404);

  // third parties see nothing
  const stranger = await createAccount("CUSTOMER");
  const strangerProv = await createAccount("PROVIDER");
  for (const t of [stranger.token, strangerProv.token]) {
    assert.equal((await api.get(`/conversations/${id}`, t)).status, 404);
    assert.equal((await api.get(`/conversations/${id}/messages`, t)).status, 404);
    assert.equal((await api.post(`/conversations/${id}/messages`, t, { body: "hi" })).status, 404);
    assert.equal((await api.patch(`/conversations/${id}/read`, t)).status, 404);
    assert.equal((await api.get("/conversations", t)).json.data.length, 0);
  }
  assert.equal((await api.get("/conversations", admin.token)).status, 403, "admins have no chat inbox");
  assert.equal((await api.get("/conversations")).status, 401);

  // validation
  assert.equal((await api.post(`/conversations/${id}/messages`, w.customer.token, { body: "   " })).status, 400);
  assert.equal((await api.post(`/conversations/${id}/messages`, w.customer.token, { body: "x".repeat(2001) })).status, 400);
  assert.equal((await api.post(`/conversations/${id}/messages`, w.customer.token, { body: "<script></script>" })).status, 400, "nothing left after stripping");
  assert.equal((await api.post(`/conversations/${id}/messages`, w.customer.token, { body: "hi", extra: 1 })).status, 400);
  assert.equal((await api.get(`/conversations/not-a-uuid/messages`, w.customer.token)).status, 400);

  // the other side deactivated → cannot receive
  await (await db()).account.update({ where: { id: w.provider.account.id }, data: { status: "SUSPENDED" } });
  assert.equal((await api.post(`/conversations/${id}/messages`, w.customer.token, { body: "hello?" })).status, 409);
});

/* ------------------------------------------------------------------ broadcast ------------------------------------------------------------------ */
test("broadcast: needs Settings permission, validates, reaches the audience and queues e-mail", { skip }, async () => {
  const customer = await createAccount("CUSTOMER", { email: `bc.${uniq()}@test.local` });
  const support = await createAdmin("support");
  const body = { title: "Eid holiday notice", body: "We are closed on Eid day.", audience: "CUSTOMERS", channels: ["in_app", "email"], href: "/services" };
  assert.equal((await api.post("/admin/notifications/broadcast", customer.token, body)).status, 403);
  assert.equal((await api.post("/admin/notifications/broadcast", support.token, body)).status, 403, "support has no Settings → edit");
  assert.equal((await api.post("/admin/notifications/broadcast", admin.token, { ...body, audience: "EVERYONE" })).status, 400);
  assert.equal((await api.post("/admin/notifications/broadcast", admin.token, { ...body, href: "https://evil.example" })).status, 400, "internal paths only");
  assert.equal((await api.post("/admin/notifications/broadcast", admin.token, { ...body, channels: [] })).status, 400);

  const sent = await api.post("/admin/notifications/broadcast", admin.token, body);
  assert.equal(sent.status, 201, sent.text);
  assert.ok(sent.json.data.recipients >= 1);
  const mine = (await inbox(customer.token)).data.find((n: any) => n.event === "broadcast");
  assert.equal(mine.title, "Eid holiday notice");
  assert.equal(mine.type, "SYSTEM");
  assert.equal(mine.href, "/services");
  assert.equal((await (await db()).outbox.count({ where: { userId: customer.account.id, channel: "EMAIL" } })), 1);
  // providers were not in the audience
  const provider = await createAccount("PROVIDER");
  assert.equal((await inbox(provider.token)).data.filter((n: any) => n.event === "broadcast").length, 0);
  // history + audit
  const hist = await api.get("/admin/notifications/broadcasts", admin.token);
  assert.equal(hist.status, 200);
  assert.equal(hist.json.data[0].title, "Eid holiday notice");
  const audit = await api.get("/admin/audit-logs?search=Eid", admin.token);
  assert.equal(audit.status, 200);
});

/* ------------------------------------------------------------------ outbox ------------------------------------------------------------------ */
test("outbox: sends queued mail, retries with back-off, gives up after the maximum attempts", { skip }, async () => {
  const { enqueueEmail, processOutbox, setSenders } = await import("../src/modules/notifications/outbox.js");
  const { env } = await import("../src/config/env.js");
  const prisma = await db();
  const sentTo: string[] = [];
  let failNext = false;
  setSenders({
    EMAIL: { send: async (r) => { if (failNext) throw new Error("SMTP down"); sentTo.push(r.to); } },
  });
  try {
    const to = `out.${uniq()}@test.local`;
    const ok = await enqueueEmail({ to, subject: "Hello", body: "Body" });
    await processOutbox(new Date(), [ok.id]);
    assert.ok(sentTo.includes(to));
    assert.equal((await prisma.outbox.findUniqueOrThrow({ where: { id: ok.id } })).status, "SENT");

    // failure → stays PENDING with attempts + a later retry time, then FAILED at the limit
    failNext = true;
    const bad = await enqueueEmail({ to: `bad.${uniq()}@test.local`, subject: "Fails", body: "x" });
    await processOutbox(new Date(), [bad.id]);
    let row = await prisma.outbox.findUniqueOrThrow({ where: { id: bad.id } });
    assert.equal(row.status, "PENDING");
    assert.equal(row.attempts, 1);
    assert.equal(row.lastError, "SMTP down");
    assert.ok(row.nextAttemptAt.getTime() > Date.now(), "back-off pushes the next attempt into the future");
    await processOutbox(new Date(), [bad.id]);
    assert.equal((await prisma.outbox.findUniqueOrThrow({ where: { id: bad.id } })).attempts, 1, "not retried before its time");
    for (let i = 1; i < env.notifications.outboxMaxAttempts; i++) {
      await prisma.outbox.update({ where: { id: bad.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
      await processOutbox(new Date(), [bad.id]);
    }
    row = await prisma.outbox.findUniqueOrThrow({ where: { id: bad.id } });
    assert.equal(row.status, "FAILED");
    assert.equal(row.attempts, env.notifications.outboxMaxAttempts);
  } finally { setSenders({}); }
});

test("outbox: without a mail provider the rows simply stay queued", { skip }, async () => {
  const { enqueueEmail, processOutbox, setSenders } = await import("../src/modules/notifications/outbox.js");
  setSenders({});
  const row = await enqueueEmail({ to: `idle.${uniq()}@test.local`, subject: "s", body: "b" });
  await processOutbox(new Date(), [row.id]);
  assert.equal((await (await db()).outbox.findUniqueOrThrow({ where: { id: row.id } })).status, "PENDING");
});

/* ------------------------------------------------------------------ realtime ------------------------------------------------------------------ */
test("realtime: /me/stream pushes notifications and messages to the right user only", { skip }, async () => {
  const w = await makeWorld();
  const other = await createAccount("CUSTOMER");
  const { notify } = await import("../src/modules/notifications/notify.js");

  assert.equal((await fetch(`${server.url}/api/v1/me/stream`)).status, 401);
  const open = async (token: string) => {
    const ctrl = new AbortController();
    const res = await fetch(`${server.url}/api/v1/me/stream`, { headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" }, signal: ctrl.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const until = async (needle: string, ms = 3000) => {
      const t = Date.now();
      while (!buf.includes(needle)) {
        if (Date.now() - t > ms) throw new Error(`timed out waiting for ${needle}; got ${buf}`);
        const { value, done } = await Promise.race([reader.read(), new Promise<{ value: undefined; done: true }>((r) => setTimeout(() => r({ value: undefined, done: true }), 200))]);
        if (value) buf += dec.decode(value);
        if (done && !value) await new Promise((r) => setTimeout(r, 20));
      }
    };
    return { until, get buf() { return buf; }, close: () => ctrl.abort() };
  };

  const mine = await open(w.customer.token);
  const theirs = await open(other.token);
  try {
    await mine.until("event: ready");
    await notify({ userId: w.customer.account.id, type: "SYSTEM", title: "Live one" });
    await mine.until("event: notification");
    await mine.until("Live one");
    await mine.until("event: unread");
    assert.ok(!theirs.buf.includes("Live one"), "another user's stream gets nothing");

    const conv = await api.post("/conversations", w.provider.token, { participantId: w.customer.account.id });
    assert.equal(conv.status, 404, "no order yet");
    const start = await api.post("/conversations", w.customer.token, { participantId: w.provider.account.id, message: "ping" });
    assert.equal(start.status, 201, start.text);
    await mine.until("event: message"); // the sender's own tabs are updated too
  } finally { mine.close(); theirs.close(); }
});
