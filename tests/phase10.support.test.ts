import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";
import { SETTING_DEFAULTS } from "../src/modules/platform/settings.schema.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;
let admin: Awaited<ReturnType<typeof createAdmin>>;
let agent: Awaited<ReturnType<typeof createAdmin>>;
const uniq = () => Math.random().toString(36).slice(2, 8);
const db = async () => (await import("../src/config/prisma.js")).prisma;
const DAY = 86_400_000;
const leftPending: string[] = [];

before(async () => {
  if (skip) return;
  server = await startTestServer();
  api = apiClient(server.url);
  admin = await createAdmin("super_admin");
  agent = await createAdmin("support");
  assert.equal((await api.patch("/admin/settings/support", admin.token, SETTING_DEFAULTS.support)).status, 200);
});
after(async () => {
  if (skip) return;
  await (await db()).businessProfile.updateMany({ where: { id: { in: leftPending } }, data: { status: "REJECTED" } });
  await api.patch("/admin/settings/support", admin.token, SETTING_DEFAULTS.support);
  await server.close();
  await disconnectDb();
});

const makeWorld = async () => {
  const provider = await createAccount("PROVIDER", { name: `Prov ${uniq()}` });
  const biz = await api.put("/provider/business", provider.token, { businessName: `Biz ${uniq()}`, phone: "+880 1711-000000", address: "Road 5, Dhanmondi", city: "Dhaka" });
  assert.equal(biz.status, 200, biz.text);
  leftPending.push(biz.json.data.id);
  const prisma = await db();
  const service = await prisma.service.create({ data: { providerId: provider.account.id, title: `Svc ${uniq()}`, description: "<p>A long enough description.</p>", price: 100, duration: 60, status: "PUBLISHED" } });
  const customer = await createAccount("CUSTOMER", { name: `Cust ${uniq()}` });
  const address = await prisma.address.create({ data: { accountId: customer.account.id, label: "Home", line1: "House 1", area: "Banani", city: "Dhaka" } });
  return { provider, service, customer, address };
};
type World = Awaited<ReturnType<typeof makeWorld>>;
const dbOrder = async (w: World, data: Record<string, unknown> = {}) => {
  const start = new Date(Date.now() - 2 * DAY);
  return (await db()).order.create({
    data: {
      customerId: w.customer.account.id, serviceId: w.service.id, providerId: w.provider.account.id, status: "COMPLETED", scheduledAt: start, endsAt: new Date(start.getTime() + 3_600_000), completedAt: new Date(start.getTime() + 3_600_000),
      slot: "09:00 – 10:00", durationMinutes: 60, amount: 100, platformFee: 5, total: 105, addressId: w.address.id, addressSnapshot: { label: "Home", line1: "House 1", city: "Dhaka" }, ...data,
    } as never,
  });
};
const inbox = async (token: string) => (await api.get("/me/notifications?limit=50", token)).json.data as { title: string; body: string; href: string; event: string }[];
const GOOD = "My payment was taken twice for the same booking, please check.";

/* ----------------------------------------------------------------------------------------------- tickets */
test("tickets: create → staff reply → requester reply → resolve → reopen → close (with rating)", { skip }, async () => {
  const w = await makeWorld();
  const order = await dbOrder(w);
  // validation
  assert.equal((await api.post("/tickets", w.customer.token, { category: "Payouts", subject: "Wrong category here", message: GOOD })).status, 400, "provider-only category");
  assert.equal((await api.post("/tickets", w.customer.token, { category: "Payment", subject: "Hi", message: GOOD })).status, 400, "subject too short");
  assert.equal((await api.post("/tickets", w.customer.token, { category: "Payment", subject: "Charged twice", message: "<p>short</p>" })).status, 400, "message too short");
  assert.equal((await api.post("/tickets", w.customer.token, { category: "Payment", subject: "Charged twice", message: GOOD, orderId: (await dbOrder(await makeWorld())).id })).status, 404, "someone else's order");
  assert.equal((await api.post("/tickets", w.customer.token, { category: "Payment", subject: "Charged twice", message: GOOD, attachments: [{ url: "https://evil.example/x.pdf", name: "x.pdf" }] })).status, 400, "only our own uploads");
  assert.equal((await api.post("/tickets", undefined, { category: "Payment", subject: "Charged twice", message: GOOD })).status, 401);
  assert.equal((await api.post("/tickets", admin.token, { category: "Payment", subject: "Charged twice", message: GOOD })).status, 403, "admins use the admin console");

  const created = await api.post("/tickets", w.customer.token, {
    category: "Payment", subject: "Charged <b>twice</b>", message: `<p>${GOOD}</p><script>alert(1)</script>`, orderId: order.id,
    attachments: [{ url: "https://res.cloudinary.com/demo/image/upload/v1/receipt.png", name: "receipt.png" }],
  });
  assert.equal(created.status, 201, created.text);
  const t = created.json.data;
  assert.match(t.number, /^TCK-\d+$/);
  assert.equal(t.subject, "Charged twice");
  assert.equal(t.status, "OPEN");
  assert.equal(t.order.number, order.number);
  assert.ok(!("assignee" in t) && !("slaDueAt" in t), "requesters don't see internal fields");

  const one = await api.get(`/tickets/${t.number}`, w.customer.token); // by number
  assert.equal(one.status, 200, one.text);
  assert.equal(one.json.data.messages.length, 1);
  assert.ok(!one.json.data.messages[0].body.includes("script"));
  assert.equal(one.json.data.messages[0].attachments[0].name, "receipt.png");

  // admins hear about it; the ticket is unassigned and the SLA is set from settings (MEDIUM = 48h)
  assert.ok((await inbox(admin.token)).some((n) => n.event === "ticket.created" && n.body.includes(t.number)));
  const adm = await api.get(`/admin/tickets/${t.id}`, agent.token);
  assert.equal(adm.status, 200, adm.text);
  assert.equal(adm.json.data.assignee, null);
  assert.equal(adm.json.data.requester.id, w.customer.account.id);
  const hoursToSla = (new Date(adm.json.data.slaDueAt).getTime() - new Date(adm.json.data.createdAt).getTime()) / 3_600_000;
  assert.ok(Math.abs(hoursToSla - 48) < 0.1, `SLA ${hoursToSla}h`);

  // staff: internal note first — invisible to the requester, no status change, requester not notified
  const note = await api.post(`/admin/tickets/${t.id}/reply`, agent.token, { body: "<p>Looks like a double charge — checking the ledger.</p>", internal: true });
  assert.equal(note.status, 201, note.text);
  assert.equal((await api.get(`/tickets/${t.id}`, w.customer.token)).json.data.messages.length, 1);
  assert.equal((await api.get(`/admin/tickets/${t.id}`, agent.token)).json.data.status, "OPEN");
  assert.ok(!(await inbox(w.customer.token)).some((n) => n.event === "ticket.reply"));

  // public reply: first response stops the SLA clock, assigns the agent, moves to IN_REVIEW, notifies the requester
  const rep = await api.post(`/admin/tickets/${t.id}/reply`, agent.token, { body: "<p>Thanks — we found it and are fixing it.</p>" });
  assert.equal(rep.status, 201, rep.text);
  assert.equal(rep.json.data.status, "IN_REVIEW");
  assert.equal(rep.json.data.assignee.id, agent.account.id);
  assert.ok(rep.json.data.firstResponseAt && rep.json.data.firstResponseMins >= 0);
  const note2 = (await inbox(w.customer.token)).find((n) => n.event === "ticket.reply");
  assert.ok(note2 && note2.href === `/account/support/${t.number}`);
  const thread = (await api.get(`/tickets/${t.id}`, w.customer.token)).json.data;
  assert.equal(thread.messages.length, 2);
  assert.equal(thread.messages[1].authorName, "ServiceHub Support", "agent names are not shown to requesters");
  assert.ok(!("isInternal" in thread.messages[1]));
  assert.equal((await api.get(`/admin/tickets/${t.id}`, agent.token)).json.data.messages.length, 3);

  // resolve with the reply, then the customer writes again → reopened
  assert.equal((await api.post(`/admin/tickets/${t.id}/reply`, agent.token, { body: "<p>Refund issued.</p>", status: "RESOLVED" })).json.data.status, "RESOLVED");
  assert.ok((await inbox(w.customer.token)).some((n) => n.title === "Your ticket was resolved"));
  const again = await api.post(`/tickets/${t.id}/messages`, w.customer.token, { body: "It still shows twice on my statement." });
  assert.equal(again.status, 201, again.text);
  assert.equal(again.json.data.status, "OPEN");
  assert.equal(again.json.data.awaitingStaff, true);
  assert.ok((await inbox(agent.token)).some((n) => n.event === "ticket.reply"), "the assigned agent hears about it");

  // close with a rating; after that no more replies
  const closed = await api.post(`/tickets/${t.id}/close`, w.customer.token, { csat: 5 });
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.json.data.status, "CLOSED");
  assert.equal(closed.json.data.csat, 5);
  assert.equal((await api.post(`/tickets/${t.id}/messages`, w.customer.token, { body: "one more thing" })).status, 409);
  assert.equal((await api.post(`/admin/tickets/${t.id}/reply`, agent.token, { body: "<p>hello</p>" })).status, 409);
  assert.equal((await api.post(`/tickets/${t.id}/close`, w.customer.token, {})).status, 409);
});

test("tickets: IDOR, lists, filters, assignment, priority/SLA and permissions", { skip }, async () => {
  const a = await createAccount("CUSTOMER", { name: `A ${uniq()}` });
  const b = await createAccount("CUSTOMER", { name: `B ${uniq()}` });
  const p = await createAccount("PROVIDER", { name: `P ${uniq()}` });
  const tag = `tg${uniq()}`; // the database keeps tickets from earlier runs, so every search below is scoped to this run
  const mk = async (who: typeof a, subject: string, category = "Booking") => (await api.post("/tickets", who.token, { category, subject: `${subject} ${tag}`, message: GOOD })).json.data;
  const t1 = await mk(a, "First ticket of A");
  const t2 = await mk(a, "Second ticket of A", "Account");
  const tp = (await api.post("/tickets", p.token, { category: "Payouts", subject: `Where is my payout ${tag}`, message: GOOD })).json.data;
  assert.equal(tp.number.startsWith("TCK-"), true);

  // other users: 404 everywhere, lists are private
  for (const who of [b, p]) {
    assert.equal((await api.get(`/tickets/${t1.id}`, who.token)).status, 404);
    assert.equal((await api.post(`/tickets/${t1.id}/messages`, who.token, { body: "hi there" })).status, 404);
    assert.equal((await api.post(`/tickets/${t1.id}/close`, who.token, {})).status, 404);
  }
  const mine = await api.get("/me/tickets", a.token);
  assert.equal(mine.json.data.length, 2);
  assert.equal(mine.json.meta.counts.OPEN, 2);
  assert.equal((await api.get("/me/tickets?status=RESOLVED", a.token)).json.data.length, 0);
  assert.equal((await api.get(`/me/tickets?search=Second`, a.token)).json.data[0].number, t2.number);
  assert.equal((await api.get("/me/tickets", b.token)).json.data.length, 0);
  assert.equal((await api.get("/me/tickets?status=BOGUS", a.token)).status, 400);

  // admin list: permission, filters, sort, counts
  assert.equal((await api.get("/admin/tickets", a.token)).status, 403);
  const finance = await createAdmin("finance");
  assert.equal((await api.get("/admin/tickets", finance.token)).status, 403, "finance has no Support access");
  const list = await api.get(`/admin/tickets?search=${tag}&requesterRole=CUSTOMER&sort=oldest`, agent.token);
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.json.data.map((x: any) => x.number), [t1.number, t2.number]);
  assert.equal((await api.get(`/admin/tickets?requesterRole=PROVIDER&search=${tag}`, agent.token)).json.data[0].number, tp.number);
  assert.equal((await api.get(`/admin/tickets?status=OPEN,IN_REVIEW&category=Account&search=${tag}`, agent.token)).json.data[0].number, t2.number);
  assert.ok(list.json.meta.counts.OPEN >= 3 && list.json.meta.counts.unassigned >= 3);
  assert.equal((await api.get("/admin/tickets?status=NOPE", agent.token)).status, 400);
  assert.equal((await api.get("/admin/tickets?assignee=zzz", agent.token)).status, 400);

  // assignment: needs an active admin; moves OPEN → IN_REVIEW; "mine" filter; assignee is told
  assert.equal((await api.patch(`/admin/tickets/${t1.id}/assign`, agent.token, { assigneeId: a.account.id })).status, 400, "a customer is not an agent");
  const asg = await api.patch(`/admin/tickets/${t1.id}/assign`, agent.token, { assigneeId: agent.account.id });
  assert.equal(asg.status, 200, asg.text);
  assert.equal(asg.json.data.status, "IN_REVIEW");
  assert.ok((await inbox(agent.token)).some((n) => n.event === "ticket.assigned" && n.body.includes(t1.number)));
  assert.ok((await api.get("/admin/tickets?assignee=me", agent.token)).json.data.some((x: any) => x.number === t1.number));
  assert.equal((await api.patch(`/admin/tickets/${t1.id}/assign`, agent.token, { assigneeId: null })).json.data.assignee, null);

  // priority recalculates the SLA from creation; the same value again is a 409
  const hi = await api.patch(`/admin/tickets/${t2.id}/priority`, agent.token, { priority: "URGENT" });
  assert.equal(hi.status, 200, hi.text);
  const dueH = (new Date(hi.json.data.slaDueAt).getTime() - new Date(hi.json.data.createdAt).getTime()) / 3_600_000;
  assert.ok(Math.abs(dueH - 4) < 0.1, `URGENT SLA ${dueH}h`);
  assert.equal((await api.patch(`/admin/tickets/${t2.id}/priority`, agent.token, { priority: "URGENT" })).status, 409);
  assert.equal((await api.get(`/admin/tickets?priority=URGENT&search=${tag}`, agent.token)).json.data[0].number, t2.number);
  assert.equal((await api.get(`/admin/tickets?sort=priority&search=${tag}&requesterRole=CUSTOMER`, agent.token)).json.data[0].number, t2.number, "urgent first");

  // overdue: an unanswered OPEN ticket past its SLA
  await (await db()).ticket.update({ where: { id: t2.id }, data: { slaDueAt: new Date(Date.now() - 3_600_000) } });
  const od = await api.get(`/admin/tickets?overdue=true&search=${tag}`, agent.token);
  assert.deepEqual(od.json.data.map((x: any) => x.number), [t2.number]);
  assert.equal(od.json.data[0].overdue, true);

  // status changes
  assert.equal((await api.patch(`/admin/tickets/${t2.id}/status`, agent.token, { status: "RESOLVED" })).json.data.status, "RESOLVED");
  assert.equal((await api.patch(`/admin/tickets/${t2.id}/status`, agent.token, { status: "RESOLVED" })).status, 409);
  assert.equal((await api.patch(`/admin/tickets/${t2.id}/status`, agent.token, { status: "WHATEVER" })).status, 400);
  // the audit trail records what staff changed
  assert.equal((await api.get("/admin/audit-logs?search=ticket", admin.token)).status, 200);
});

test("tickets: canned replies CRUD and auto-close of resolved tickets", { skip }, async () => {
  const label = `Refund done ${uniq()}`;
  assert.equal((await api.post("/admin/canned-replies", (await createAccount("CUSTOMER")).token, { label, body: "<p>Your refund is on its way.</p>" })).status, 403);
  const created = await api.post("/admin/canned-replies", agent.token, { label, body: "<p>Your <b>refund</b> is on its way.</p><script>x</script>" });
  assert.equal(created.status, 201, created.text);
  assert.ok(!created.json.data.body.includes("script"));
  assert.equal((await api.post("/admin/canned-replies", agent.token, { label, body: "<p>duplicate name</p>" })).status, 409);
  assert.equal((await api.post("/admin/canned-replies", agent.token, { label: "x", body: "<p>too short label</p>" })).status, 400);
  assert.ok((await api.get("/admin/canned-replies", agent.token)).json.data.some((r: any) => r.label === label));
  const id = created.json.data.id as string;
  assert.equal((await api.patch(`/admin/canned-replies/${id}`, agent.token, { body: "<p>Updated text.</p>" })).json.data.body, "<p>Updated text.</p>");
  assert.equal((await api.patch(`/admin/canned-replies/${id}`, agent.token, {})).status, 400);
  assert.equal((await api.del(`/admin/canned-replies/${id}`, agent.token)).status, 403, "support can edit but not delete");
  assert.equal((await api.del(`/admin/canned-replies/${id}`, admin.token)).status, 200);
  assert.equal((await api.del(`/admin/canned-replies/${id}`, admin.token)).status, 404);

  // resolved for more than a week → closed by the housekeeping job; recent ones stay
  const u = await createAccount("CUSTOMER");
  const mk = async () => (await api.post("/tickets", u.token, { category: "Other", subject: "Housekeeping test", message: GOOD })).json.data.id as string;
  const old = await mk(); const fresh = await mk();
  const prisma = await db();
  await prisma.ticket.update({ where: { id: old }, data: { status: "RESOLVED", resolvedAt: new Date(Date.now() - 8 * DAY) } });
  await prisma.ticket.update({ where: { id: fresh }, data: { status: "RESOLVED", resolvedAt: new Date(Date.now() - 1 * DAY) } });
  const { autoCloseResolved } = await import("../src/modules/support/ticket.service.js");
  assert.ok((await autoCloseResolved(7)) >= 1);
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: old } })).status, "CLOSED");
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: fresh } })).status, "RESOLVED");
});

/* ----------------------------------------------------------------------------------------------- disputes */
test("disputes: opening rules, one per order, third parties see nothing", { skip }, async () => {
  const w = await makeWorld();
  const completed = await dbOrder(w);
  const pending = await dbOrder(w, { status: "PENDING", completedAt: null });
  const future = await dbOrder(w, { status: "CONFIRMED", completedAt: null, scheduledAt: new Date(Date.now() + 2 * DAY), endsAt: new Date(Date.now() + 2 * DAY + 3_600_000) });
  const stale = await dbOrder(w, { completedAt: new Date(Date.now() - 30 * DAY), endsAt: new Date(Date.now() - 30 * DAY), updatedAt: new Date() });
  const body = { reason: "POOR_QUALITY", description: "The work was incomplete and the leak came back the same day." };
  const open = (orderId: string, token = w.customer.token, b: Record<string, unknown> = body) => api.post(`/orders/${orderId}/dispute`, token, b);

  assert.equal((await open(pending.id)).status, 409, "pending orders cannot be disputed");
  assert.equal((await open(future.id)).status, 409, "a booking that has not started");
  assert.equal((await open(completed.id, w.customer.token, { reason: "NOPE", description: body.description })).status, 400);
  assert.equal((await open(completed.id, w.customer.token, { reason: "NO_SHOW", description: "too short" })).status, 400);
  assert.equal((await open(completed.id, (await createAccount("CUSTOMER")).token)).status, 404, "not their order");
  assert.equal((await open(completed.id, admin.token)).status, 403);
  // the window comes from settings → support.disputeWindowDays (default 14)
  await (await db()).order.update({ where: { id: stale.id }, data: { completedAt: new Date(Date.now() - 30 * DAY) } });
  assert.equal((await open(stale.id)).status, 409, "older than the dispute window");

  const r = await open(completed.id);
  assert.equal(r.status, 201, r.text);
  const d = r.json.data;
  assert.match(d.number, /^DSP-\d+$/);
  assert.equal(d.status, "OPEN");
  assert.equal(d.reason, "POOR_QUALITY");
  assert.equal(d.amount, 105);
  assert.equal(d.messages.length, 1);
  assert.equal(d.timeline[0].label, "Dispute opened by the customer");
  assert.ok(!("priority" in d) && !("slaDueAt" in d), "parties don't see staff fields");
  assert.equal((await open(completed.id)).status, 409, "one dispute per order");
  assert.equal((await open(completed.id, w.provider.token)).status, 409, "the provider cannot open a second one either");

  // the other party and the admins are told
  assert.ok((await inbox(w.provider.token)).some((n) => n.event === "dispute.opened" && n.href === `/provider/p_support/disputes/${d.id}`));
  assert.ok((await inbox(admin.token)).some((n) => n.event === "dispute.opened" && n.body.includes(d.number)));

  // visibility
  const stranger = await createAccount("CUSTOMER");
  const otherProv = await createAccount("PROVIDER");
  for (const who of [stranger, otherProv]) {
    assert.equal((await api.get(`/disputes/${d.id}`, who.token)).status, 404);
    assert.equal((await api.post(`/disputes/${d.id}/messages`, who.token, { body: "hello" })).status, 404);
    assert.equal((await api.get("/me/disputes", who.token)).json.data.length, 0);
  }
  assert.equal((await api.get(`/disputes/${d.number}`, w.provider.token)).status, 200, "the provider side sees it by number");
  assert.equal((await api.get("/me/disputes", w.customer.token)).json.data.length, 1);
  assert.equal((await api.get("/me/disputes?status=RESOLVED", w.customer.token)).json.data.length, 0);

  // staff-side priority from the reason, SLA from settings
  const adm = await api.get(`/admin/disputes/${d.id}`, agent.token);
  assert.equal(adm.status, 200, adm.text);
  assert.equal(adm.json.data.priority, "MEDIUM");
  assert.equal(adm.json.data.customer.id, w.customer.account.id);
  assert.ok(Math.abs((new Date(adm.json.data.slaDueAt).getTime() - new Date(adm.json.data.createdAt).getTime()) / 3_600_000 - 72) < 0.1);
});

test("disputes: shared thread, admin messages by audience, internal notes, evidence, escalate, assign, permissions", { skip }, async () => {
  const w = await makeWorld();
  const order = await dbOrder(w);
  const d = (await api.post(`/orders/${order.id}/dispute`, w.provider.token, { reason: "NO_SHOW", description: "The customer was not at home at the agreed time and did not answer." })).json.data;
  assert.equal((await api.get(`/admin/disputes/${d.id}`, agent.token)).json.data.priority, "HIGH", "NO_SHOW starts at HIGH");
  assert.ok((await inbox(w.customer.token)).some((n) => n.event === "dispute.opened"));

  // both sides talk in one thread
  assert.equal((await api.post(`/disputes/${d.id}/messages`, w.customer.token, { body: "<p>I was home all day, nobody came.</p>" })).status, 201);
  assert.equal((await api.post(`/disputes/${d.id}/messages`, w.provider.token, { body: "I have the GPS log from the trip." })).status, 201);
  assert.equal((await api.post(`/disputes/${d.id}/messages`, w.provider.token, { body: "  " })).status, 400);
  assert.equal((await api.get(`/disputes/${d.id}`, w.customer.token)).json.data.messages.length, 3);

  // admin: to the customer only, to the provider only, to both, and an internal note
  const send = (b: Record<string, unknown>) => api.post(`/admin/disputes/${d.id}/messages`, agent.token, b);
  assert.equal((await send({ body: "<p>Customer: please share your door-camera footage.</p>", to: "CUSTOMER" })).status, 201);
  assert.equal((await send({ body: "<p>Provider: please upload the GPS log.</p>", to: "PROVIDER" })).status, 201);
  assert.equal((await send({ body: "<p>To both: we are reviewing.</p>" })).status, 201);
  assert.equal((await send({ body: "<p>Internal: customer has 3 earlier disputes.</p>", internal: true })).status, 201);
  const texts = (who: World["customer"]) => api.get(`/disputes/${d.id}`, who.token).then((r) => (r.json.data.messages as { body: string }[]).map((m) => m.body).join("|"));
  const cust = await texts(w.customer); const prov = await texts(w.provider);
  assert.ok(cust.includes("door-camera") && !cust.includes("GPS log.") && cust.includes("To both") && !cust.includes("Internal"));
  assert.ok(prov.includes("GPS log.") && !prov.includes("door-camera") && prov.includes("To both") && !prov.includes("Internal"));
  const full = (await api.get(`/admin/disputes/${d.id}`, agent.token)).json.data;
  assert.equal(full.messages.length, 7);
  assert.equal(full.status, "UNDER_REVIEW", "the first public staff message takes it under review");
  assert.equal(full.assignee.id, agent.account.id);
  assert.ok((await inbox(w.customer.token)).some((n) => n.event === "dispute.message"));

  // evidence: the upload endpoint says clearly that file storage is not set up (tests blank the Cloudinary keys); the DB half works
  const form = new FormData(); form.append("file", new Blob(["%PDF-1.4 test"], { type: "application/pdf" }), "log.pdf");
  const up = await fetch(`${server.url}/api/v1/disputes/${d.id}/evidence`, { method: "POST", headers: { Authorization: `Bearer ${w.provider.token}` }, body: form });
  assert.equal(up.status, 503);
  assert.equal((await fetch(`${server.url}/api/v1/disputes/${d.id}/evidence`, { method: "POST", headers: { Authorization: `Bearer ${w.provider.token}` }, body: new FormData() })).status, 400, "no file");
  const { recordEvidence } = await import("../src/modules/support/dispute.service.js");
  await recordEvidence({ id: w.provider.account.id, role: "PROVIDER" }, d.id, { url: "https://res.cloudinary.com/demo/raw/upload/gps.pdf", publicId: "t/gps", bytes: 1200, fileName: "gps.pdf", mimeType: "application/pdf" });
  const ev = (await api.get(`/disputes/${d.id}`, w.customer.token)).json.data;
  assert.equal(ev.evidence.length, 1);
  assert.equal(ev.evidence[0].uploaderRole, "PROVIDER");
  assert.ok(ev.timeline.some((t: any) => t.label.includes("added evidence")));

  // escalate (support can), resolve needs `approve` (support cannot)
  assert.equal((await api.post(`/admin/disputes/${d.id}/escalate`, agent.token, { note: "" })).status, 400);
  const esc = await api.post(`/admin/disputes/${d.id}/escalate`, agent.token, { note: "<p>Needs a senior decision</p>" });
  assert.equal(esc.status, 200, esc.text);
  assert.equal(esc.json.data.status, "ESCALATED");
  assert.equal((await api.post(`/admin/disputes/${d.id}/escalate`, agent.token, { note: "again" })).status, 409);
  assert.equal((await api.post(`/admin/disputes/${d.id}/resolve`, agent.token, { resolution: "DISMISS", note: "no" })).status, 403);
  assert.equal((await api.patch(`/admin/disputes/${d.id}/priority`, agent.token, { priority: "URGENT" })).json.data.priority, "URGENT");
  assert.equal((await api.patch(`/admin/disputes/${d.id}/assign`, agent.token, { assigneeId: w.customer.account.id })).status, 400);
  const list = await api.get(`/admin/disputes?status=ESCALATED&search=${d.number}`, agent.token);
  assert.equal(list.json.data[0].id, d.id);
  assert.ok(list.json.meta.counts.ESCALATED >= 1);
  assert.equal((await api.get("/admin/disputes", w.customer.token)).status, 403);
  assert.equal((await api.get("/admin/disputes", (await createAdmin("finance")).token)).status, 403);

  // resolve without money
  const done = await api.post(`/admin/disputes/${d.id}/resolve`, admin.token, { resolution: "DISMISS", note: "<p>The GPS log shows the provider arrived and waited 30 minutes.</p>" });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.data.status, "RESOLVED");
  assert.equal(done.json.data.resolution, "DISMISS");
  assert.equal(done.json.data.refund, null);
  assert.ok((await inbox(w.customer.token)).some((n) => n.title === "Dispute resolved" && n.body.includes("no refund")));
  assert.ok((await inbox(w.provider.token)).some((n) => n.title === "Dispute resolved"));
  const after = (await api.get(`/disputes/${d.id}`, w.customer.token)).json.data;
  assert.equal(after.resolution, "DISMISS");
  assert.ok(after.resolutionNote.includes("GPS log"));
  assert.equal((await api.post(`/disputes/${d.id}/messages`, w.customer.token, { body: "wait" })).status, 409, "closed for messages");
  assert.equal((await api.post(`/admin/disputes/${d.id}/resolve`, admin.token, { resolution: "DISMISS", note: "again" })).status, 409);
  assert.equal((await api.post(`/admin/disputes/${d.id}/messages`, agent.token, { body: "late" })).status, 409);
  // validation of the body itself
  assert.equal((await api.post(`/admin/disputes/${d.id}/resolve`, admin.token, { resolution: "PARTIAL_REFUND", note: "no amount" })).status, 400);
  assert.equal((await api.post(`/admin/disputes/${d.id}/resolve`, admin.token, { resolution: "DISMISS", amount: 5, note: "dismiss with amount" })).status, 400);
  assert.equal((await api.post(`/admin/disputes/${d.id}/resolve`, admin.token, { resolution: "BOGUS", note: "x" })).status, 400);
});

test("disputes: resolving with a refund goes through the Phase 7 refund service (partial, full, no payment, retry-safe)", { skip }, async () => {
  const prisma = await db();
  const payOnline = async (w: World, order: { id: string }) => {
    const c = await api.post("/payments/checkout", w.customer.token, { orderId: order.id, method: "CARD" });
    assert.equal(c.status, 201, c.text);
    assert.equal((await api.post("/payments/sandbox/complete", w.customer.token, { paymentId: c.json.data.payment.id, cardNumber: "4242 4242 4242 4242" })).status, 200);
    return c.json.data.payment.id as string;
  };
  const make = async (w: World) => {
    // paid while still upcoming (the payment flow needs that), then the booking happened
    const order = await dbOrder(w, { status: "CONFIRMED", completedAt: null, scheduledAt: new Date(Date.now() + 3 * DAY), endsAt: new Date(Date.now() + 3 * DAY + 3_600_000) });
    const paymentId = await payOnline(w, order);
    await prisma.order.update({ where: { id: order.id }, data: { scheduledAt: new Date(Date.now() - 2 * DAY), endsAt: new Date(Date.now() - 2 * DAY + 3_600_000), status: "IN_PROGRESS" } });
    const d = (await api.post(`/orders/${order.id}/dispute`, w.customer.token, { reason: "OVERCHARGE", description: "The provider asked for extra cash on site on top of the price." })).json.data;
    return { order, paymentId, d };
  };
  const ledgerBalanced = async () => assert.equal((await api.get("/admin/ledger/integrity", admin.token)).json.data.balanced, true);

  // partial refund
  const w = await makeWorld();
  const { d, paymentId } = await make(w);
  const resolve = (id: string, b: Record<string, unknown>, token = admin.token) => api.post(`/admin/disputes/${id}/resolve`, token, b);
  assert.equal((await resolve(d.id, { resolution: "PARTIAL_REFUND", amount: 9999, note: "<p>Too much</p>" })).status, 400, "more than was paid");
  assert.equal((await prisma.dispute.findUniqueOrThrow({ where: { id: d.id } })).status !== "RESOLVED", true);
  const part = await resolve(d.id, { resolution: "PARTIAL_REFUND", amount: 40, note: "<p>Refunding the extra cash the provider asked for.</p>" });
  assert.equal(part.status, 200, part.text);
  assert.equal(part.json.data.status, "RESOLVED");
  assert.equal(part.json.data.resolution, "PARTIAL_REFUND");
  assert.equal(part.json.data.resolutionAmount, 40);
  assert.equal(part.json.data.refund.status, "PROCESSED");
  assert.equal(part.json.data.refund.amount, 40);
  const pay = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
  assert.equal(pay.status, "PARTIALLY_REFUNDED");
  assert.equal(Number(pay.refundedAmount), 40);
  const refund = await prisma.refund.findUniqueOrThrow({ where: { id: part.json.data.refund.id } });
  assert.equal(refund.requestedByRole, "ADMIN");
  assert.ok(refund.reason.includes(d.number));
  assert.ok((await inbox(w.customer.token)).some((n) => n.event === "refund.processed"), "the Phase 7 refund notification still fires");
  assert.ok((await inbox(w.customer.token)).some((n) => n.event === "dispute.resolved" && n.body.includes("partial refund")));
  await ledgerBalanced();
  const audit = await api.get(`/admin/audit-logs?search=${d.number}`, admin.token);
  assert.equal(audit.status, 200);

  // full refund of what is left
  const w2 = await makeWorld();
  const full = await make(w2);
  const r2 = await resolve(full.d.id, { resolution: "REFUND", note: "<p>The work was not done.</p>" });
  assert.equal(r2.status, 200, r2.text);
  assert.equal(r2.json.data.resolutionAmount, 105);
  assert.equal((await prisma.payment.findUniqueOrThrow({ where: { id: full.paymentId } })).status, "REFUNDED");
  await ledgerBalanced();

  // an order that was never paid online cannot be refunded through a dispute
  const w3 = await makeWorld();
  const unpaid = await dbOrder(w3);
  const d3 = (await api.post(`/orders/${unpaid.id}/dispute`, w3.customer.token, { reason: "LATE_ARRIVAL", description: "The technician arrived over two hours late without notice." })).json.data;
  const no = await resolve(d3.id, { resolution: "REFUND", note: "<p>Refund</p>" });
  assert.equal(no.status, 409, no.text);
  assert.equal((await prisma.dispute.findUniqueOrThrow({ where: { id: d3.id } })).status, "OPEN", "still open");
  assert.equal((await prisma.refund.count({ where: { orderId: unpaid.id } })), 0, "no refund row was created");

  // gateway refuses → the dispute stays open, the refund waits in the queue, and resolving again retries THAT refund (no second one)
  const w4 = await makeWorld();
  const flaky = await make(w4);
  const { getGateway, setGateway } = await import("../src/modules/payments/gateway/gateway.js");
  const real = getGateway();
  setGateway(Object.assign(Object.create(Object.getPrototypeOf(real)), real, { refund: async () => { throw new Error("gateway down"); } }));
  try {
    const bad = await resolve(flaky.d.id, { resolution: "REFUND", note: "<p>Refund please</p>" });
    assert.equal(bad.status, 502, bad.text);
  } finally { setGateway(real); }
  const stuck = await prisma.dispute.findUniqueOrThrow({ where: { id: flaky.d.id } });
  assert.notEqual(stuck.status, "RESOLVED");
  assert.ok(stuck.refundId, "the refund is remembered");
  assert.equal((await prisma.refund.count({ where: { orderId: flaky.order.id } })), 1);
  const retry = await resolve(flaky.d.id, { resolution: "REFUND", note: "<p>Refund please</p>" });
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.json.data.refund.status, "PROCESSED");
  assert.equal((await prisma.refund.count({ where: { orderId: flaky.order.id } })), 1, "same refund, not a second one");
  await ledgerBalanced();
});
