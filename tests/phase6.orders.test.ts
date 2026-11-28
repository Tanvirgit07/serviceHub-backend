import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";
import { roomyFreePlan } from "./helpers/plans.js";
import { addDays, localParts, weekdayOf, zonedToUtc } from "../src/utils/timezone.js";
import { ALLOWED_TRANSITIONS, canTransition } from "../src/modules/orders/order.rules.js";
import { DEFAULT_BUSINESS_SETTINGS, WEEK_DAYS } from "../src/modules/business/business.validation.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;
let admin: Awaited<ReturnType<typeof createAdmin>>;
const uniq = () => Math.random().toString(36).slice(2, 8);
const DESC = "<p>A long enough description for the booking tests to be happy with it.</p>";
const TZ = "Asia/Dhaka";
const db = async () => (await import("../src/config/prisma.js")).prisma;
const leftPending: string[] = [];

const PLATFORM = { general: { timezone: TZ }, commission: { platformFee: 5, taxRate: 0 }, booking: { cancellationHours: 24, autoCompleteDays: 3, maxAdvanceDays: 30, requireProviderAccept: true, allowReschedule: true } };
const applyPlatform = async () => { for (const [g, v] of Object.entries(PLATFORM)) assert.equal((await api.patch(`/admin/settings/${g}`, admin.token, v)).status, 200); };

let restorePlan: () => Promise<void> = async () => {};
before(async () => {
  if (skip) return;
  restorePlan = await roomyFreePlan(); // many staff / services per provider in these tests
  server = await startTestServer();
  api = apiClient(server.url);
  admin = await createAdmin("super_admin");
  await applyPlatform();
});
after(async () => {
  if (skip) return;
  await restorePlan();
  await (await db()).businessProfile.updateMany({ where: { id: { in: leftPending } }, data: { status: "REJECTED" } });
  await applyPlatform();
  await server.close();
  await disconnectDb();
});

/* ------------------------------------------ helpers ------------------------------------------ */
const today = () => localParts(new Date(), TZ).date;
const dayOf = (offset: number) => addDays(today(), offset);
const at = (date: string, hhmm: string) => zonedToUtc(date, hhmm, TZ);

const settingsBody = (over: { booking?: Record<string, unknown>; pricing?: Record<string, unknown>; payments?: Record<string, unknown>; open?: Record<string, { open: boolean; from: string; to: string }> } = {}) => ({
  ...DEFAULT_BUSINESS_SETTINGS,
  hours: Object.fromEntries(WEEK_DAYS.map((d) => [d, over.open?.[d] ?? { open: true, from: "09:00", to: "13:00" }])),
  booking: { ...DEFAULT_BUSINESS_SETTINGS.booking, minNoticeHours: 0, maxPerDay: 50, bufferMinutes: 0, autoAccept: false, ...over.booking },
  pricing: { ...DEFAULT_BUSINESS_SETTINGS.pricing, ...over.pricing },
  payments: { ...DEFAULT_BUSINESS_SETTINGS.payments, ...over.payments },
});

const addDoc = async (providerId: string) => {
  const { recordDocument } = await import("../src/modules/business/business.service.js");
  return recordDocument(providerId, "Owner", "TRADE_LICENSE", { url: `https://res.cloudinary.com/x/doc-${uniq()}.pdf`, publicId: `x/${uniq()}`, bytes: 1234, fileName: "licence.pdf", mimeType: "application/pdf" });
};

/** provider (verified business, hours 09:00–13:00 every day) + a published 60 min / 50.00 service + a customer with an address. */
const makeWorld = async (o: Parameters<typeof settingsBody>[0] & { verified?: boolean; duration?: number | null; price?: number } = {}) => {
  const provider = await createAccount("PROVIDER", { name: `Prov ${uniq()}` });
  const biz = await api.put("/provider/business", provider.token, { businessName: `Biz ${uniq()}`, phone: "+880 1711-000000", address: "Road 5, Dhanmondi", city: "Dhaka" });
  assert.equal(biz.status, 200, biz.text);
  const businessId = biz.json.data.id as string;
  assert.equal((await api.put("/provider/business/settings", provider.token, settingsBody(o))).status, 200);
  if (o.verified === false) leftPending.push(businessId);
  else { await addDoc(provider.account.id); assert.equal((await api.post(`/admin/businesses/${businessId}/verify`, admin.token, {})).status, 200); }
  const prisma = await db();
  const service = await prisma.service.create({
    data: { providerId: provider.account.id, title: `Svc ${uniq()}`, description: DESC, price: o.price ?? 50, duration: o.duration === undefined ? 60 : o.duration, status: "PUBLISHED" },
  });
  const customer = await createAccount("CUSTOMER", { name: `Cust ${uniq()}` });
  const address = await prisma.address.create({ data: { accountId: customer.account.id, label: "Home", line1: "House 1, Road 2", area: "Banani", city: "Dhaka" } });
  return { provider: { ...provider, businessId }, service, customer, address };
};
type World = Awaited<ReturnType<typeof makeWorld>>;

const extraCustomer = async (w: World) => {
  const c = await createAccount("CUSTOMER", { name: `Cust ${uniq()}` });
  const address = await (await db()).address.create({ data: { accountId: c.account.id, label: "Office", line1: "Tower 9", city: "Dhaka" } });
  return { ...c, address };
};
const slotsOf = async (serviceId: string, date: string) => {
  const r = await api.get(`/services/${serviceId}/slots?date=${date}`);
  assert.equal(r.status, 200, r.text);
  return r.json.data as { start: string; end: string; label: string; available: boolean; reason?: string }[];
};
const book = (w: World, scheduledAt: string, extra: Record<string, unknown> = {}, who = w.customer, addressId = w.address.id) =>
  api.post("/orders", who.token, { serviceId: w.service.id, scheduledAt, addressId, confirmDuplicate: true, ...extra }); // most tests book repeatedly on purpose; the duplicate guard has its own test
/** books slot #index of `date` through the API */
const bookSlot = async (w: World, date: string, index = 0, who = w.customer, addressId = w.address.id) => {
  const slots = await slotsOf(w.service.id, date);
  const r = await book(w, slots[index]!.start, {}, who, addressId);
  assert.equal(r.status, 201, r.text);
  return r.json.data as { id: string; number: string; status: string; [k: string]: any };
};
/** an order row straight in the database (any status / time) */
const dbOrder = async (w: World, data: Record<string, unknown> = {}) => {
  const start = (data.scheduledAt as Date | undefined) ?? at(dayOf(3), "09:00");
  return (await db()).order.create({
    data: {
      customerId: w.customer.account.id, serviceId: w.service.id, providerId: w.provider.account.id, scheduledAt: start, endsAt: new Date(start.getTime() + 3_600_000),
      slot: "09:00 – 10:00", durationMinutes: 60, amount: 50, platformFee: 5, total: 55, ...data,
    } as never,
  });
};
const events = async (orderId: string) => (await (await db()).orderEvent.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } }));
const statusOf = async (orderId: string) => (await (await db()).order.findUniqueOrThrow({ where: { id: orderId } })).status;

/* ------------------------------------------ units ------------------------------------------ */
test("timezone helpers: Asia/Dhaka (+6), Europe/London DST, round trips", () => {
  assert.equal(zonedToUtc("2026-12-01", "10:00", "Asia/Dhaka").toISOString(), "2026-12-01T04:00:00.000Z");
  assert.equal(zonedToUtc("2026-07-01", "10:00", "Europe/London").toISOString(), "2026-07-01T09:00:00.000Z");
  assert.equal(zonedToUtc("2026-12-01", "10:00", "Europe/London").toISOString(), "2026-12-01T10:00:00.000Z");
  assert.equal(zonedToUtc("2026-12-01", "10:00", "Asia/Kolkata").toISOString(), "2026-12-01T04:30:00.000Z");
  assert.deepEqual(localParts(new Date("2026-12-01T20:30:00Z"), "Asia/Dhaka"), { date: "2026-12-02", time: "02:30", weekday: "Wednesday" });
  assert.equal(weekdayOf("2026-12-01"), "Tuesday");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
});

test("state machine: the transitions map is the only source of truth", () => {
  assert.deepEqual(ALLOWED_TRANSITIONS.PENDING, ["CONFIRMED", "CANCELLED"]);
  assert.deepEqual(ALLOWED_TRANSITIONS.IN_PROGRESS, ["COMPLETED", "CANCELLED"]);
  for (const terminal of ["COMPLETED", "CANCELLED", "NO_SHOW"] as const) assert.deepEqual(ALLOWED_TRANSITIONS[terminal], []);
  const all = Object.keys(ALLOWED_TRANSITIONS) as (keyof typeof ALLOWED_TRANSITIONS)[];
  let legal = 0;
  for (const a of all) for (const b of all) if (canTransition(a, b)) legal++;
  assert.equal(legal, 2 + 4 + 2);
  assert.equal(canTransition("PENDING", "COMPLETED"), false);
  assert.equal(canTransition("CANCELLED", "CONFIRMED"), false);
});

/* ------------------------------------------- slots ------------------------------------------- */
test("slots: hours grid, public access, validation, closed days, override, blocked date", { skip }, async () => {
  const w = await makeWorld();
  const date = dayOf(5);
  const slots = await slotsOf(w.service.id, date);
  assert.deepEqual(slots.map((s) => s.label), ["09:00 – 10:00", "10:00 – 11:00", "11:00 – 12:00", "12:00 – 13:00"]);
  assert.equal(slots[0]!.start, at(date, "09:00").toISOString());
  assert.equal(slots[0]!.end, at(date, "10:00").toISOString());
  assert.ok(slots.every((s) => s.available && s.reason === undefined));

  for (const q of ["", "?date=2026-13-40", "?date=tomorrow", `?date=${date}&x=1`]) assert.equal((await api.get(`/services/${w.service.id}/slots${q}`)).status, 400, q);
  assert.equal((await api.get(`/services/not-a-uuid/slots?date=${date}`)).status, 400);
  assert.equal((await api.get(`/services/00000000-0000-4000-8000-000000000000/slots?date=${date}`)).status, 404);
  assert.equal((await api.get(`/services/${w.service.id}/slots?date=${date}`, w.customer.token)).status, 200, "also fine when signed in");

  // a draft service / an unverified business is not bookable
  const draft = await (await db()).service.create({ data: { providerId: w.provider.account.id, title: `Draft ${uniq()}`, description: DESC, price: 10, status: "DRAFT" } });
  assert.equal((await api.get(`/services/${draft.id}/slots?date=${date}`)).status, 404);
  const unverified = await makeWorld({ verified: false });
  assert.equal((await api.get(`/services/${unverified.service.id}/slots?date=${date}`)).status, 404);

  // provider turns accepting off → 409; availability off → 409
  assert.equal((await api.put("/provider/business", w.provider.token, { isAcceptingOrders: false })).status, 200);
  assert.equal((await api.get(`/services/${w.service.id}/slots?date=${date}`)).status, 409);
  assert.equal((await api.put("/provider/business", w.provider.token, { isAcceptingOrders: true })).status, 200);

  // weekly override replaces the business hours for that weekday
  const day = weekdayOf(date);
  assert.equal((await api.put("/provider/calendar/availability", w.provider.token, { override: { [day]: { open: true, from: "10:00", to: "12:00" } } })).status, 200);
  assert.deepEqual((await slotsOf(w.service.id, date)).map((s) => s.label), ["10:00 – 11:00", "11:00 – 12:00"]);
  assert.equal((await slotsOf(w.service.id, addDays(date, 1))).length, 4, "other days keep the business hours");
  assert.equal((await api.put("/provider/calendar/availability", w.provider.token, { override: { [day]: { open: false, from: "10:00", to: "12:00" } } })).status, 200);
  assert.deepEqual(await slotsOf(w.service.id, date), [], "a closed weekday has no slots");
  assert.equal((await api.put("/provider/calendar/availability", w.provider.token, { override: {} })).status, 200);
  assert.equal((await slotsOf(w.service.id, date)).length, 4);

  // blocked date
  const blocked = await api.post("/provider/calendar/blocked-dates", w.provider.token, { date, reason: "Eid holiday" });
  assert.equal(blocked.status, 201, blocked.text);
  const b = await slotsOf(w.service.id, date);
  assert.ok(b.length === 4 && b.every((s) => !s.available && s.reason === "blocked"));
  const blockedBook = await book(w, b[0]!.start);
  assert.equal(blockedBook.status, 409);
  assert.equal((await api.del(`/provider/calendar/blocked-dates/${blocked.json.data.id}`, w.provider.token)).status, 200);
  assert.ok((await slotsOf(w.service.id, date)).every((s) => s.available));
});

test("slots: min notice, max advance days, maxPerDay, buffer, service duration, existing bookings", { skip }, async () => {
  // min notice: a week of notice makes every slot of date+5 unavailable, the past too
  const strict = await makeWorld({ booking: { minNoticeHours: 24 * 7 } });
  assert.ok((await slotsOf(strict.service.id, dayOf(5))).every((s) => s.reason === "min_notice"));
  assert.ok((await slotsOf(strict.service.id, dayOf(-1))).every((s) => s.reason === "min_notice"), "the past is never bookable");
  assert.ok((await slotsOf(strict.service.id, dayOf(9))).every((s) => s.available));

  // max advance (platform default 30 days)
  assert.ok((await slotsOf(strict.service.id, dayOf(31))).every((s) => s.reason === "too_far"));
  assert.ok((await slotsOf(strict.service.id, dayOf(30))).every((s) => s.reason !== "too_far"));

  // maxPerDay = 2
  const capped = await makeWorld({ booking: { maxPerDay: 2 } });
  const date = dayOf(6);
  await bookSlot(capped, date, 0);
  const second = await extraCustomer(capped);
  await bookSlot(capped, date, 1, second as never, second.address.id);
  const after = await slotsOf(capped.service.id, date);
  assert.deepEqual(after.map((s) => s.reason ?? "free"), ["day_full", "day_full", "day_full", "day_full"]);
  assert.equal((await book(capped, after[3]!.start)).status, 409);

  // buffer 30: 60 min service → grid 09:00, 10:30, 12:00 (the buffer is part of the grid)
  const buf = await makeWorld({ booking: { bufferMinutes: 30 } });
  assert.deepEqual((await slotsOf(buf.service.id, date)).map((s) => s.label), ["09:00 – 10:00", "10:30 – 11:30", "12:00 – 13:00"]);
  // a second 30 min service of the same provider: grid every 60 min; the booked 09:00–10:00 + 30 min buffer blocks 10:00
  const short = await (await db()).service.create({ data: { providerId: buf.provider.account.id, title: `Short ${uniq()}`, description: DESC, price: 20, duration: 30, status: "PUBLISHED" } });
  await bookSlot(buf, date, 0);
  const s2 = await slotsOf(short.id, date);
  assert.deepEqual(s2.map((s) => s.label), ["09:00 – 09:30", "10:00 – 10:30", "11:00 – 11:30", "12:00 – 12:30"]);
  assert.deepEqual(s2.map((s) => s.reason ?? "free"), ["booked", "booked", "free", "free"]);

  // duration null → 60 minutes; 150 minutes → one slot per 150
  const long = await makeWorld({ duration: 150 });
  assert.deepEqual((await slotsOf(long.service.id, date)).map((s) => s.label), ["09:00 – 11:30"]);
  const noDuration = await makeWorld({ duration: null });
  assert.equal((await slotsOf(noDuration.service.id, date)).length, 4);

  // cancelling frees the slot again
  const world = await makeWorld();
  const o = await bookSlot(world, date, 1);
  assert.equal((await slotsOf(world.service.id, date))[1]!.reason, "booked");
  assert.equal((await api.post(`/orders/${o.id}/cancel`, world.customer.token, {})).status, 200);
  assert.equal((await slotsOf(world.service.id, date))[1]!.available, true);
});

/* ------------------------------------------ booking ------------------------------------------ */
test("booking: happy path across customer, provider and admin with money snapshot and timeline", { skip }, async () => {
  const w = await makeWorld({ pricing: { taxPercent: 10, travelFee: 3 } });
  const date = dayOf(4);
  const created = await bookSlot(w, date, 1);
  assert.equal(created.status, "PENDING");
  assert.match(created.number, /^ORD-\d+$/);
  assert.equal(created.slot, "10:00 – 11:00");
  assert.equal(created.durationMinutes, 60);
  assert.equal(created.date, date);
  assert.deepEqual([created.amount, created.platformFee, created.tax, created.travelFee, created.total], [50, 5, 5, 3, 63]);
  assert.equal(created.paymentStatus, "UNPAID");
  assert.deepEqual(created.address, { label: "Home", line1: "House 1, Road 2", area: "Banani", city: "Dhaka" });
  assert.equal(created.service.id, w.service.id);
  assert.equal(created.provider.id, w.provider.account.id);
  assert.deepEqual(created.events.map((e: any) => e.type), ["created"]);

  // the service price changes afterwards: the order keeps its snapshot
  await (await db()).service.update({ where: { id: w.service.id }, data: { price: 999 } });
  assert.equal((await api.get(`/me/orders/${created.id}`, w.customer.token)).json.data.total, 63);

  // customer list + detail
  const mine = await api.get("/me/orders?status=PENDING", w.customer.token);
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.json.data.map((o: any) => o.id), [created.id]);
  assert.equal(mine.json.meta.counts.PENDING, 1);
  assert.equal(mine.json.meta.total, 1);
  assert.equal((await api.get("/me/orders?search=zzzz-nothing", w.customer.token)).json.data.length, 0);
  assert.equal((await api.get(`/me/orders?search=${created.number}`, w.customer.token)).json.data.length, 1);

  // provider sees it, with the customer's contact
  const plist = await api.get("/provider/orders", w.provider.token);
  assert.deepEqual(plist.json.data.map((o: any) => o.id), [created.id]);
  assert.equal(plist.json.data[0].customer.name, w.customer.account.name);
  assert.equal(plist.json.meta.counts.PENDING, 1);

  const accept = await api.post(`/orders/${created.id}/accept`, w.provider.token);
  assert.equal(accept.status, 200, accept.text);
  assert.equal(accept.json.data.status, "CONFIRMED");
  assert.equal((await api.post(`/orders/${created.id}/start`, w.provider.token)).json.data.status, "IN_PROGRESS");
  const done = await api.post(`/orders/${created.id}/complete`, w.provider.token);
  assert.equal(done.json.data.status, "COMPLETED");
  assert.ok(done.json.data.completedAt);
  assert.ok(done.json.data.startedAt);
  assert.deepEqual(done.json.data.events.map((e: any) => [e.type, e.fromStatus, e.toStatus]), [["created", null, "PENDING"], ["confirmed", "PENDING", "CONFIRMED"], ["started", "CONFIRMED", "IN_PROGRESS"], ["completed", "IN_PROGRESS", "COMPLETED"]]);

  // same order, same timeline in all three apps
  const cust = (await api.get(`/me/orders/${created.id}`, w.customer.token)).json.data;
  const adm = (await api.get(`/admin/orders/${created.id}`, admin.token)).json.data;
  assert.equal(cust.status, "COMPLETED");
  assert.deepEqual(adm.events.map((e: any) => e.id), cust.events.map((e: any) => e.id));
  assert.equal(adm.number, created.number);
  assert.equal(adm.customer.email, w.customer.account.email);
});

test("booking: validation, price tampering, address ownership, payment method, notes sanitizing", { skip }, async () => {
  const w = await makeWorld({ payments: { cash: false } });
  const slot = (await slotsOf(w.service.id, dayOf(4)))[0]!;
  const ok = { serviceId: w.service.id, scheduledAt: slot.start, addressId: w.address.id };

  // never trust the client: any money / status / provider field is rejected
  for (const extra of [{ price: 1 }, { amount: 1 }, { total: 0 }, { platformFee: 0 }, { tax: 0 }, { status: "CONFIRMED" }, { providerId: w.customer.account.id }, { paymentStatus: "PAID" }, { number: "ORD-1" }]) {
    const r = await api.post("/orders", w.customer.token, { ...ok, ...extra });
    assert.equal(r.status, 400, JSON.stringify(extra));
  }
  for (const bad of [{ serviceId: "x" }, { serviceId: undefined }, { scheduledAt: "tomorrow" }, { scheduledAt: undefined }, { scheduledAt: "2026-12-01" }, { addressId: undefined }, { addressId: "nope" }, { notes: "x".repeat(1001) }, { paymentMethod: "CHEQUE" }]) {
    assert.equal((await api.post("/orders", w.customer.token, { ...ok, ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await api.post("/orders", w.customer.token, { ...ok, serviceId: "00000000-0000-4000-8000-000000000000" })).status, 404);

  // somebody else's address
  const other = await extraCustomer(w);
  assert.equal((await api.post("/orders", w.customer.token, { ...ok, addressId: other.address.id })).status, 400);
  // a time that is not a slot of the grid / the past / outside the window
  assert.equal((await api.post("/orders", w.customer.token, { ...ok, scheduledAt: at(dayOf(4), "09:30").toISOString() })).status, 400);
  assert.equal((await api.post("/orders", w.customer.token, { ...ok, scheduledAt: at(dayOf(-2), "09:00").toISOString() })).status, 409);
  assert.equal((await api.post("/orders", w.customer.token, { ...ok, scheduledAt: at(dayOf(45), "09:00").toISOString() })).status, 409);
  // a payment method the business does not accept
  assert.equal((await api.post("/orders", w.customer.token, { ...ok, paymentMethod: "CASH" })).status, 400);

  const created = await api.post("/orders", w.customer.token, { ...ok, paymentMethod: "BKASH", notes: "  Ring the <b>bell</b><script>alert(1)</script> twice  " });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.data.notes, "Ring the bell twice");
  assert.equal(created.json.data.paymentMethod, "BKASH");

  // RBAC
  assert.equal((await api.post("/orders", undefined, ok)).status, 401);
  assert.equal((await api.post("/orders", w.provider.token, ok)).status, 403);
  assert.equal((await api.post("/orders", admin.token, ok)).status, 403);

  // draft / unverified business: not bookable
  const draft = await (await db()).service.create({ data: { providerId: w.provider.account.id, title: `Draft ${uniq()}`, description: DESC, price: 10, status: "DRAFT" } });
  assert.equal((await api.post("/orders", w.customer.token, { ...ok, serviceId: draft.id })).status, 404);
  await (await db()).service.update({ where: { id: w.service.id }, data: { availability: false } });
  assert.equal((await api.post("/orders", w.customer.token, { ...ok, scheduledAt: (await slotsOf(w.service.id, dayOf(5)).catch(() => [slot]))[0]!.start })).status, 409);
});

test("booking: auto-accept needs business autoAccept AND platform requireProviderAccept=false", { skip }, async () => {
  const w = await makeWorld({ booking: { autoAccept: true } });
  const first = await bookSlot(w, dayOf(4), 0);
  assert.equal(first.status, "PENDING", "platform still requires provider acceptance");
  try {
    assert.equal((await api.patch("/admin/settings/booking", admin.token, { requireProviderAccept: false })).status, 200);
    const second = await bookSlot(w, dayOf(4), 1);
    assert.equal(second.status, "CONFIRMED");
    assert.deepEqual(second.events.map((e: any) => [e.type, e.actor.role]), [["created", "CUSTOMER"], ["confirmed", "SYSTEM"]]);
    const manual = await makeWorld();
    assert.equal((await bookSlot(manual, dayOf(4), 0)).status, "PENDING", "the business has autoAccept off");
  } finally {
    await applyPlatform();
  }
});

test("booking: maintenance mode answers 503 on writes", { skip }, async () => {
  const w = await makeWorld();
  const slot = (await slotsOf(w.service.id, dayOf(4)))[0]!;
  try {
    assert.equal((await api.patch("/admin/settings/maintenance", admin.token, { enabled: true })).status, 200);
    assert.equal((await book(w, slot.start)).status, 503);
    assert.equal((await api.get(`/services/${w.service.id}/slots?date=${dayOf(4)}`)).status, 200, "public reads still work");
  } finally {
    await api.patch("/admin/settings/maintenance", admin.token, { enabled: false });
  }
  assert.equal((await book(w, slot.start)).status, 201);
});

test("booking: parallel requests for one slot — exactly one wins (no double booking)", { skip }, async () => {
  const w = await makeWorld();
  const date = dayOf(7);
  const slot = (await slotsOf(w.service.id, date))[2]!;
  const customers = await Promise.all(Array.from({ length: 8 }, () => extraCustomer(w)));
  const results = await Promise.all(customers.map((c) => api.post("/orders", c.token, { serviceId: w.service.id, scheduledAt: slot.start, addressId: c.address.id })));
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, 409, 409, 409, 409, 409, 409, 409], JSON.stringify(results.map((r) => r.text.slice(0, 80))));
  const rows = await (await db()).order.count({ where: { providerId: w.provider.account.id, scheduledAt: new Date(slot.start) } });
  assert.equal(rows, 1);

  // overlapping slots of different services of the same provider are protected as well
  const other = await (await db()).service.create({ data: { providerId: w.provider.account.id, title: `Other ${uniq()}`, description: DESC, price: 10, duration: 120, status: "PUBLISHED" } });
  const clash = await api.post("/orders", customers[0]!.token, { serviceId: other.id, scheduledAt: at(date, "11:00").toISOString(), addressId: customers[0]!.address.id });
  assert.equal(clash.status, 409, "11:00–13:00 overlaps the booked 11:00–12:00");
});

test("booking: same service twice is allowed, but the same day asks first (DUPLICATE_BOOKING) — a double submit creates one order", { skip }, async () => {
  const w = await makeWorld();
  const date = dayOf(6);
  const slots = await slotsOf(w.service.id, date);
  const post = (start: string, extra: Record<string, unknown> = {}) => api.post("/orders", w.customer.token, { serviceId: w.service.id, scheduledAt: start, addressId: w.address.id, ...extra });

  assert.equal((await post(slots[0]!.start)).status, 201);
  // same service, same day, other slot → warned with a machine-readable code, nothing created
  const warn = await post(slots[2]!.start);
  assert.equal(warn.status, 409);
  assert.equal(warn.json.code, "DUPLICATE_BOOKING");
  assert.match(warn.json.message, /already have this service booked/);
  assert.equal(await (await db()).order.count({ where: { customerId: w.customer.account.id } }), 1);
  // the customer confirms → allowed (e.g. a second AC)
  assert.equal((await post(slots[2]!.start, { confirmDuplicate: true })).status, 201);
  // a different day needs no confirmation
  assert.equal((await post((await slotsOf(w.service.id, dayOf(8)))[0]!.start)).status, 201);

  // a double click (two simultaneous submits for the same slot, no confirmation) → exactly one order
  const w2 = await makeWorld();
  const s2 = (await slotsOf(w2.service.id, dayOf(6)))[0]!;
  const both = await Promise.all([0, 1].map(() => api.post("/orders", w2.customer.token, { serviceId: w2.service.id, scheduledAt: s2.start, addressId: w2.address.id })));
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
  assert.equal(await (await db()).order.count({ where: { customerId: w2.customer.account.id } }), 1);

  // a cancelled booking does not count
  const w3 = await makeWorld();
  const s3 = await slotsOf(w3.service.id, dayOf(6));
  const first = await api.post("/orders", w3.customer.token, { serviceId: w3.service.id, scheduledAt: s3[0]!.start, addressId: w3.address.id });
  assert.equal(first.status, 201);
  assert.equal((await api.post(`/orders/${first.json.data.id}/cancel`, w3.customer.token, {})).status, 200);
  assert.equal((await api.post("/orders", w3.customer.token, { serviceId: w3.service.id, scheduledAt: s3[2]!.start, addressId: w3.address.id })).status, 201);
});

/* ------------------------------------------ cash on service ------------------------------------------ */
const CASH_DEFAULTS = { maxOrderAmount: 500, maxProviderDue: 300, maxNoShows: 3, noShowWindowDays: 90 };
const setCash = async (patch: Partial<typeof CASH_DEFAULTS>) => assert.equal((await api.patch("/admin/settings/cash", admin.token, patch)).status, 200);
const wrongCode = (code: string) => (code === "0000" ? "1111" : "0000");
const cashOrder = async (w: World, date: string, index = 0, who = w.customer, addressId = w.address.id) => {
  const slots = await slotsOf(w.service.id, date);
  const r = await book(w, slots[index]!.start, { paymentMethod: "CASH" }, who, addressId);
  assert.equal(r.status, 201, r.text);
  return r.json.data as { id: string };
};
const accept = async (w: World, id: string) => assert.equal((await api.post(`/orders/${id}/accept`, w.provider.token, {})).status, 200);

test("cash: the completion code — shown only to the customer, required (and rate limited) for the provider, books the cash on completion", { skip }, async () => {
  await setCash(CASH_DEFAULTS);
  const w = await makeWorld();
  const order = await cashOrder(w, dayOf(5));
  // PENDING: no code yet; after accept the customer gets one
  assert.equal((await api.get(`/me/orders/${order.id}`, w.customer.token)).json.data.completionCode, null);
  await accept(w, order.id);
  const code = (await api.get(`/me/orders/${order.id}`, w.customer.token)).json.data.completionCode as string;
  assert.match(code, /^\d{4}$/);
  // providers and admins never receive it, but the provider is told a code is needed
  const seenByProvider = (await api.get(`/provider/orders/${order.id}`, w.provider.token)).json.data;
  assert.equal(seenByProvider.completionCode, undefined);
  assert.equal(seenByProvider.completionCodeRequired, true);
  assert.equal(JSON.stringify((await api.get(`/admin/orders/${order.id}`, admin.token)).json.data).includes(code), false);

  // no code / malformed / wrong → refused and the order stays open
  const complete = (body: Record<string, unknown>) => api.post(`/orders/${order.id}/complete`, w.provider.token, body);
  const none = await complete({});
  assert.equal(none.status, 400);
  assert.equal(none.json.code, "COMPLETION_CODE_REQUIRED");
  assert.equal((await complete({ code: "12" })).status, 400);
  const bad = await complete({ code: wrongCode(code) });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, "COMPLETION_CODE_INVALID");
  assert.match(bad.json.message, /4 tries left/);
  assert.equal(await statusOf(order.id), "CONFIRMED");
  // the customer cannot complete, and cannot read another customer's code
  assert.equal((await api.post(`/orders/${order.id}/complete`, w.customer.token, { code })).status, 403);
  const stranger = await extraCustomer(w);
  assert.equal((await api.get(`/me/orders/${order.id}`, stranger.token)).status, 404);

  // the right code completes it AND books the cash (the customer never pressed "confirm cash" at checkout)
  const ok = await complete({ code });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.data.status, "COMPLETED");
  const pay = await (await db()).payment.findFirstOrThrow({ where: { orderId: order.id } });
  assert.deepEqual([pay.method, pay.status], ["CASH", "PAID"]);
  assert.equal((await api.get(`/me/orders/${order.id}`, w.customer.token)).json.data.completionCode, null, "no code once the job is done");

  // too many wrong codes lock the order for the provider
  const locked = await cashOrder(w, dayOf(5), 2);
  await accept(w, locked.id);
  const lockedCode = (await api.get(`/me/orders/${locked.id}`, w.customer.token)).json.data.completionCode as string;
  for (let i = 0; i < 5; i++) assert.equal((await api.post(`/orders/${locked.id}/complete`, w.provider.token, { code: wrongCode(lockedCode) })).status, 400);
  const after = await api.post(`/orders/${locked.id}/complete`, w.provider.token, { code: lockedCode });
  assert.equal(after.status, 409);
  assert.equal(after.json.code, "COMPLETION_CODE_LOCKED");
  assert.equal(await statusOf(locked.id), "CONFIRMED");

  // an order paid by card needs no code
  const card = await bookSlot(w, dayOf(9));
  await accept(w, card.id);
  assert.equal((await api.get(`/me/orders/${card.id}`, w.customer.token)).json.data.completionCode, null);
  assert.equal((await api.post(`/orders/${card.id}/complete`, w.provider.token, {})).status, 200);
});

test("cash: guard rails — order size, provider dues (netted against the cash commission) and repeated no-shows", { skip }, async () => {
  try {
    // 1. order size (total here is 55)
    await setCash({ ...CASH_DEFAULTS, maxOrderAmount: 40 });
    const w = await makeWorld();
    const slots = await slotsOf(w.service.id, dayOf(5));
    const big = await book(w, slots[0]!.start, { paymentMethod: "CASH" });
    assert.equal(big.status, 409);
    assert.equal(big.json.code, "CASH_NOT_AVAILABLE");
    assert.match(big.json.message, /up to USD 40/);
    assert.equal((await book(w, slots[0]!.start, { paymentMethod: "CARD" })).status, 201, "card is still fine");
    assert.equal((await api.post("/payments/checkout", w.customer.token, { orderId: (await (await db()).order.findFirstOrThrow({ where: { customerId: w.customer.account.id } })).id, method: "CASH" })).status, 409, "checkout enforces it too");

    // 2. provider dues: completing one cash job leaves the provider owing commission + fee (10) → at a limit of 5 no new cash bookings
    await setCash({ ...CASH_DEFAULTS, maxProviderDue: 5 });
    const w2 = await makeWorld();
    const first = await cashOrder(w2, dayOf(5));
    await accept(w2, first.id);
    const firstCode = (await api.get(`/me/orders/${first.id}`, w2.customer.token)).json.data.completionCode as string;
    assert.equal((await api.post(`/orders/${first.id}/complete`, w2.provider.token, { code: firstCode })).status, 200);
    const earn = (await api.get("/provider/earnings", w2.provider.token)).json.data;
    assert.equal(earn.cash.paused, true);
    assert.equal(earn.cash.limit, 5);
    assert.ok(earn.cash.owed >= 5);
    const other = await extraCustomer(w2);
    const refused = await book(w2, (await slotsOf(w2.service.id, dayOf(6)))[0]!.start, { paymentMethod: "CASH" }, other, other.address.id);
    assert.equal(refused.status, 409);
    assert.equal(refused.json.code, "CASH_NOT_AVAILABLE");
    assert.doesNotMatch(refused.json.message, /owe|due|balance/i, "the provider's balance is never revealed to the customer");
    assert.equal((await book(w2, (await slotsOf(w2.service.id, dayOf(6)))[0]!.start, { paymentMethod: "CARD" }, other, other.address.id)).status, 201);
    await setCash({ ...CASH_DEFAULTS, maxProviderDue: 0 }); // 0 = no limit
    assert.equal((await book(w2, (await slotsOf(w2.service.id, dayOf(7)))[0]!.start, { paymentMethod: "CASH" }, other, other.address.id)).status, 201);

    // 3. repeated no-shows
    await setCash({ ...CASH_DEFAULTS, maxNoShows: 2 });
    const w3 = await makeWorld();
    for (const d of [10, 11]) await dbOrder(w3, { status: "NO_SHOW", scheduledAt: at(dayOf(d), "09:00") });
    const flaky = await book(w3, (await slotsOf(w3.service.id, dayOf(5)))[0]!.start, { paymentMethod: "CASH" });
    assert.equal(flaky.status, 409);
    assert.equal(flaky.json.code, "CASH_NOT_AVAILABLE");
    assert.match(flaky.json.message, /missed bookings/);
    assert.equal((await book(w3, (await slotsOf(w3.service.id, dayOf(5)))[0]!.start, { paymentMethod: "CARD" })).status, 201);
  } finally {
    await setCash(CASH_DEFAULTS);
  }
});

/* ------------------------------------- state machine over HTTP ------------------------------------- */
test("every illegal transition answers 409 and leaves the order and its timeline untouched", { skip }, async () => {
  const w = await makeWorld();
  const past = at(dayOf(-1), "09:00");
  const mk = (status: string) => dbOrder(w, { status, scheduledAt: past });
  const calls: [string, (id: string) => Promise<{ status: number }>][] = [
    ["accept", (id) => api.post(`/orders/${id}/accept`, w.provider.token)],
    ["decline", (id) => api.post(`/orders/${id}/decline`, w.provider.token, { reason: "Not possible" })],
    ["start", (id) => api.post(`/orders/${id}/start`, w.provider.token)],
    ["complete", (id) => api.post(`/orders/${id}/complete`, w.provider.token)],
    ["no-show", (id) => api.post(`/orders/${id}/no-show`, w.provider.token)],
    ["provider cancel", (id) => api.post(`/orders/${id}/cancel`, w.provider.token, { reason: "Cannot make it" })],
    ["customer cancel", (id) => api.post(`/orders/${id}/cancel`, w.customer.token, {})],
    ["reschedule", (id) => api.post(`/orders/${id}/reschedule`, w.customer.token, { scheduledAt: at(dayOf(5), "10:00").toISOString() })],
    ["admin cancel", (id) => api.post(`/admin/orders/${id}/cancel`, admin.token, { reason: "Force cancel" })],
  ];
  // which actions are LEGAL from each status (everything else must be 409)
  const legal: Record<string, string[]> = {
    PENDING: ["accept", "decline", "provider cancel", "customer cancel", "reschedule", "admin cancel"],
    CONFIRMED: ["start", "complete", "no-show", "provider cancel", "customer cancel", "reschedule", "admin cancel"],
    IN_PROGRESS: ["complete", "admin cancel"],
    COMPLETED: [], CANCELLED: [], NO_SHOW: [],
  };
  for (const [status, allowed] of Object.entries(legal)) {
    for (const [name, call] of calls) {
      if (allowed.includes(name)) continue;
      const o = await mk(status);
      const before = (await events(o.id)).length;
      const r = await call(o.id);
      assert.equal(r.status, 409, `${name} from ${status}`);
      assert.equal(await statusOf(o.id), status, `${name} from ${status} must not change the status`);
      assert.equal((await events(o.id)).length, before, `${name} from ${status} must not write an event`);
    }
  }
  // legal ones really work (spot check every status that has any)
  const p = await mk("PENDING");
  assert.equal((await api.post(`/orders/${p.id}/accept`, w.provider.token)).status, 200);
  const c = await mk("CONFIRMED");
  assert.equal((await api.post(`/orders/${c.id}/no-show`, w.provider.token)).json.data.status, "NO_SHOW");
  const i = await mk("IN_PROGRESS");
  assert.equal((await api.post(`/admin/orders/${i.id}/cancel`, admin.token, { reason: "Force cancel" })).json.data.status, "CANCELLED");
  const direct = await mk("CONFIRMED");
  assert.equal((await api.post(`/orders/${direct.id}/complete`, w.provider.token)).json.data.status, "COMPLETED");

  // a no-show cannot be recorded before the booking time
  const future = await dbOrder(w, { status: "CONFIRMED", scheduledAt: at(dayOf(4), "09:00") });
  assert.equal((await api.post(`/orders/${future.id}/no-show`, w.provider.token)).status, 409);
  // decline / cancel need a reason
  const pend = await mk("PENDING");
  assert.equal((await api.post(`/orders/${pend.id}/decline`, w.provider.token, {})).status, 400);
  assert.equal((await api.post(`/orders/${pend.id}/decline`, w.provider.token, { reason: "ab" })).status, 400);
  assert.equal((await api.post(`/orders/${pend.id}/cancel`, w.provider.token, {})).status, 400);
  const declined = await api.post(`/orders/${pend.id}/decline`, w.provider.token, { reason: "<b>Fully</b> booked" });
  assert.equal(declined.status, 200);
  assert.equal(declined.json.data.cancelReason, "Fully booked");
  assert.equal(declined.json.data.cancelledBy, "PROVIDER");
  assert.equal(declined.json.data.events.at(-1).type, "declined");
});

test("concurrent decisions on one order: exactly one wins, the state and timeline stay consistent", { skip }, async () => {
  const w = await makeWorld();
  const o = await dbOrder(w, { status: "PENDING" });
  const [a, b, c] = await Promise.all([
    api.post(`/orders/${o.id}/accept`, w.provider.token),
    api.post(`/orders/${o.id}/decline`, w.provider.token, { reason: "Too busy this day" }),
    api.post(`/orders/${o.id}/cancel`, w.customer.token, {}),
  ]);
  const statuses = [a.status, b.status, c.status].sort();
  assert.deepEqual(statuses, [200, 409, 409]);
  const final = await statusOf(o.id);
  const ev = await events(o.id);
  const winner = ev.filter((e) => e.fromStatus === "PENDING");
  assert.equal(winner.length, 1, "exactly one transition out of PENDING was recorded");
  assert.equal(winner[0]!.toStatus, final);
});

/* ------------------------------------------- IDOR / RBAC ------------------------------------------- */
test("IDOR: customers and providers only ever reach their own orders (404), roles are enforced", { skip }, async () => {
  const a = await makeWorld();
  const b = await makeWorld();
  const o = await bookSlot(a, dayOf(4), 0);
  const stranger = b.customer;

  assert.equal((await api.get(`/me/orders/${o.id}`, stranger.token)).status, 404);
  assert.equal((await api.post(`/orders/${o.id}/cancel`, stranger.token, {})).status, 404);
  assert.equal((await api.post(`/orders/${o.id}/reschedule`, stranger.token, { scheduledAt: at(dayOf(5), "10:00").toISOString() })).status, 404);
  assert.deepEqual((await api.get("/me/orders", stranger.token)).json.data, []);
  assert.equal((await api.get(`/order/${o.id}`, stranger.token)).status, 404, "legacy detail is private too");
  assert.equal((await api.patch(`/order/${o.id}/cancel`, stranger.token)).status, 404);

  const rival = b.provider;
  assert.equal((await api.get(`/provider/orders/${o.id}`, rival.token)).status, 404);
  assert.deepEqual((await api.get("/provider/orders", rival.token)).json.data, []);
  for (const path of ["accept", "start", "complete", "no-show"]) assert.equal((await api.post(`/orders/${o.id}/${path}`, rival.token)).status, 404, path);
  assert.equal((await api.post(`/orders/${o.id}/decline`, rival.token, { reason: "Not yours" })).status, 404);
  assert.equal((await api.post(`/orders/${o.id}/cancel`, rival.token, { reason: "Not yours" })).status, 404);
  assert.equal((await api.post(`/provider/orders/${o.id}/assign-staff`, rival.token, { staffId: null })).status, 404);
  assert.equal((await api.patch(`/order/${o.id}/status`, rival.token, { status: "CONFIRMED" })).status, 404);
  assert.equal(await statusOf(o.id), "PENDING");

  // wrong role
  assert.equal((await api.get("/me/orders", a.provider.token)).status, 403);
  assert.equal((await api.get("/provider/orders", a.customer.token)).status, 403);
  assert.equal((await api.post(`/orders/${o.id}/accept`, a.customer.token)).status, 403);
  assert.equal((await api.post(`/orders/${o.id}/reschedule`, a.provider.token, { scheduledAt: at(dayOf(5), "10:00").toISOString() })).status, 403);
  assert.equal((await api.get("/provider/calendar?from=2026-12-01&to=2026-12-07", a.customer.token)).status, 403);
  assert.equal((await api.put("/provider/calendar/availability", a.customer.token, { override: {} })).status, 403);
  assert.equal((await api.post(`/orders/${o.id}/cancel`, admin.token, {})).status, 403);
  for (const path of ["/me/orders", "/provider/orders", "/provider/calendar?from=2026-12-01&to=2026-12-02", "/admin/orders", "/admin/bookings/calendar?from=2026-12-01&to=2026-12-02"]) assert.equal((await api.get(path)).status, 401, path);
  assert.equal((await api.post(`/orders/${o.id}/accept`)).status, 401);
});

/* ------------------------------------------- cancellation ------------------------------------------- */
test("cancellation: free window flag, reasons, who cancelled, provider cancel", { skip }, async () => {
  const w = await makeWorld();
  const soon = new Date(Date.now() + 2 * 3_600_000);
  const far = at(dayOf(10), "09:00");

  const late = await dbOrder(w, { status: "CONFIRMED", scheduledAt: soon, endsAt: new Date(soon.getTime() + 3_600_000) });
  const r = await api.post(`/orders/${late.id}/cancel`, w.customer.token, { reason: "<i>Sorry</i>, something came up" });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.status, "CANCELLED");
  assert.equal(r.json.data.lateCancellation, true);
  assert.equal(r.json.data.cancelledBy, "CUSTOMER");
  assert.equal(r.json.data.cancelReason, "Sorry, something came up");
  assert.ok(r.json.data.cancelledAt);
  assert.equal(r.json.data.events.at(-1).type, "cancelled");

  const early = await dbOrder(w, { status: "CONFIRMED", scheduledAt: far });
  const e = await api.post(`/orders/${early.id}/cancel`, w.customer.token, {});
  assert.equal(e.json.data.lateCancellation, false);
  assert.equal(e.json.data.cancelReason, "");

  const pending = await dbOrder(w, { status: "PENDING", scheduledAt: soon, endsAt: new Date(soon.getTime() + 3_600_000) });
  assert.equal((await api.post(`/orders/${pending.id}/cancel`, w.customer.token, {})).json.data.lateCancellation, false, "nobody committed yet — never a late cancellation");

  assert.equal((await api.post(`/orders/${early.id}/cancel`, w.customer.token, {})).status, 409, "cancelling twice");
  assert.equal((await api.post(`/orders/${early.id}/cancel`, w.customer.token, { reason: "x".repeat(501) })).status, 400);

  // the window is the stricter of platform and business hours
  const strict = await makeWorld({ booking: { cancellationHours: 24 * 30 } });
  const o = await dbOrder(strict, { status: "CONFIRMED", scheduledAt: at(dayOf(10), "09:00") });
  assert.equal((await api.post(`/orders/${o.id}/cancel`, strict.customer.token, {})).json.data.lateCancellation, true);

  // provider cancels a confirmed booking
  const conf = await dbOrder(w, { status: "CONFIRMED", scheduledAt: far });
  const pc = await api.post(`/orders/${conf.id}/cancel`, w.provider.token, { reason: "Technician is ill" });
  assert.equal(pc.status, 200);
  assert.equal(pc.json.data.cancelledBy, "PROVIDER");
  assert.equal(pc.json.data.lateCancellation, false);
});

/* ------------------------------------------- reschedule ------------------------------------------- */
test("reschedule: request, approve, reject, conflicts, platform switch", { skip }, async () => {
  const w = await makeWorld();
  const date = dayOf(5);
  const o = await bookSlot(w, date, 0);
  const slots = await slotsOf(w.service.id, date);
  const target = slots[2]!;

  // validation
  assert.equal((await api.post(`/orders/${o.id}/reschedule`, w.customer.token, {})).status, 400);
  assert.equal((await api.post(`/orders/${o.id}/reschedule`, w.customer.token, { scheduledAt: slots[0]!.start })).status, 400, "same time");
  assert.equal((await api.post(`/orders/${o.id}/reschedule`, w.customer.token, { scheduledAt: at(date, "09:30").toISOString() })).status, 400, "not a slot");
  assert.equal((await api.post(`/orders/${o.id}/reschedule`, w.customer.token, { scheduledAt: at(dayOf(-3), "09:00").toISOString() })).status, 409, "past");

  const req = await api.post(`/orders/${o.id}/reschedule`, w.customer.token, { scheduledAt: target.start, note: "Need it later" });
  assert.equal(req.status, 201, req.text);
  const pr = req.json.data.pendingReschedule;
  assert.equal(pr.status, "PENDING");
  assert.equal(pr.newSlot, "11:00 – 12:00");
  assert.equal(req.json.data.slot, "09:00 – 10:00", "nothing moves before the provider decides");
  assert.equal((await api.post(`/orders/${o.id}/reschedule`, w.customer.token, { scheduledAt: slots[3]!.start })).status, 409, "only one pending request");
  assert.equal((await api.get(`/provider/orders/${o.id}`, w.provider.token)).json.data.pendingReschedule.id, pr.id);

  // not the provider of the order → 404, the customer cannot decide
  const rival = (await makeWorld()).provider;
  assert.equal((await api.post(`/provider/reschedules/${pr.id}/approve`, rival.token)).status, 404);
  assert.equal((await api.post(`/provider/reschedules/${pr.id}/approve`, w.customer.token)).status, 403);

  const approved = await api.post(`/provider/reschedules/${pr.id}/approve`, w.provider.token, { note: "Fine" });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.json.data.slot, "11:00 – 12:00");
  assert.equal(approved.json.data.scheduledAt, target.start);
  assert.equal(approved.json.data.pendingReschedule, null);
  assert.equal(approved.json.data.reschedules[0].status, "APPROVED");
  assert.deepEqual(approved.json.data.events.map((e: any) => e.type), ["created", "reschedule_requested", "rescheduled"]);
  assert.equal((await api.post(`/provider/reschedules/${pr.id}/approve`, w.provider.token)).status, 409, "already decided");
  assert.equal((await api.post(`/provider/reschedules/${pr.id}/reject`, w.provider.token)).status, 409);
  const freed = await slotsOf(w.service.id, date);
  assert.deepEqual(freed.map((s) => s.available), [true, true, false, true], "old slot is free, new slot is taken");

  // reject path
  const r2 = await api.post(`/orders/${o.id}/reschedule`, w.customer.token, { scheduledAt: slots[3]!.start });
  const rej = await api.post(`/provider/reschedules/${r2.json.data.pendingReschedule.id}/reject`, w.provider.token, { note: "<b>Busy</b>" });
  assert.equal(rej.status, 200);
  assert.equal(rej.json.data.slot, "11:00 – 12:00");
  assert.equal(rej.json.data.reschedules[0].status, "REJECTED");
  assert.equal(rej.json.data.reschedules[0].decisionNote, "Busy");
  assert.equal(rej.json.data.events.at(-1).type, "reschedule_rejected");

  // the wanted slot is taken by somebody else before the provider approves → 409 and nothing moves
  const r3 = await api.post(`/orders/${o.id}/reschedule`, w.customer.token, { scheduledAt: slots[0]!.start });
  assert.equal(r3.status, 201);
  const other = await extraCustomer(w);
  await book(w, slots[0]!.start, {}, other as never, other.address.id);
  assert.equal((await api.post(`/provider/reschedules/${r3.json.data.pendingReschedule.id}/approve`, w.provider.token)).status, 409);
  assert.equal((await api.get(`/me/orders/${o.id}`, w.customer.token)).json.data.slot, "11:00 – 12:00");

  // cancelling the order closes its pending request
  assert.equal((await api.post(`/orders/${o.id}/cancel`, w.customer.token, {})).json.data.pendingReschedule, null);
  assert.equal((await (await db()).rescheduleRequest.count({ where: { orderId: o.id, status: "PENDING" } })), 0);
  assert.equal((await api.post(`/orders/${o.id}/reschedule`, w.customer.token, { scheduledAt: slots[3]!.start })).status, 409, "cancelled orders cannot be rescheduled");

  // platform switch
  const w2 = await makeWorld();
  const o2 = await bookSlot(w2, date, 0);
  try {
    assert.equal((await api.patch("/admin/settings/booking", admin.token, { allowReschedule: false })).status, 200);
    assert.equal((await api.post(`/orders/${o2.id}/reschedule`, w2.customer.token, { scheduledAt: (await slotsOf(w2.service.id, date))[2]!.start })).status, 403);
  } finally {
    await applyPlatform();
  }
});

/* ------------------------------------------ maintenance job ------------------------------------------ */
test("maintenance job: auto-complete after autoCompleteDays, expire stale PENDING after 48h", { skip }, async () => {
  const { runOrderMaintenance } = await import("../src/modules/orders/order.jobs.js");
  const w = await makeWorld();
  const old = new Date(Date.now() - 10 * 86_400_000);
  const recent = new Date(Date.now() - 1 * 86_400_000);
  const oldEnd = { scheduledAt: old, endsAt: new Date(old.getTime() + 3_600_000) };

  const inProgress = await dbOrder(w, { status: "IN_PROGRESS", ...oldEnd });
  const confirmedPast = await dbOrder(w, { status: "CONFIRMED", ...oldEnd });
  const confirmedRecent = await dbOrder(w, { status: "CONFIRMED", scheduledAt: recent, endsAt: new Date(recent.getTime() + 3_600_000) });
  const confirmedFuture = await dbOrder(w, { status: "CONFIRMED" });
  const stalePending = await dbOrder(w, { status: "PENDING", scheduledAt: at(dayOf(9), "09:00"), createdAt: new Date(Date.now() - 49 * 3_600_000) });
  const freshPending = await dbOrder(w, { status: "PENDING", scheduledAt: at(dayOf(9), "10:00") });
  const passedPending = await dbOrder(w, { status: "PENDING", scheduledAt: new Date(Date.now() - 3_600_000), endsAt: new Date(Date.now()) });
  const legacy = await (await db()).order.create({ data: { customerId: w.customer.account.id, serviceId: w.service.id, providerId: w.provider.account.id, status: "IN_PROGRESS", updatedAt: old } });

  // a pending reschedule on the stale order is closed with it
  await (await db()).rescheduleRequest.create({ data: { orderId: stalePending.id, requestedById: w.customer.account.id, newScheduledAt: at(dayOf(9), "11:00"), newEndsAt: at(dayOf(9), "12:00"), newSlot: "11:00 – 12:00" } });

  const result = await runOrderMaintenance();
  assert.ok(result.completed >= 3 && result.expired >= 2, JSON.stringify(result));
  for (const o of [inProgress, confirmedPast, legacy]) assert.equal(await statusOf(o.id), "COMPLETED");
  for (const o of [stalePending, passedPending]) assert.equal(await statusOf(o.id), "CANCELLED");
  assert.equal(await statusOf(confirmedRecent.id), "CONFIRMED");
  assert.equal(await statusOf(confirmedFuture.id), "CONFIRMED");
  assert.equal(await statusOf(freshPending.id), "PENDING");

  const completed = (await events(inProgress.id)).at(-1)!;
  assert.deepEqual([completed.type, completed.actorRole, completed.fromStatus, completed.toStatus], ["auto_completed", "SYSTEM", "IN_PROGRESS", "COMPLETED"]);
  const expired = await (await db()).order.findUniqueOrThrow({ where: { id: stalePending.id } });
  assert.deepEqual([expired.cancelledBy, (await events(stalePending.id)).at(-1)!.type], ["SYSTEM", "expired"]);
  assert.equal(await (await db()).rescheduleRequest.count({ where: { orderId: stalePending.id, status: "PENDING" } }), 0);
  assert.ok((await (await db()).order.findUniqueOrThrow({ where: { id: inProgress.id } })).completedAt);

  // idempotent
  const again = await runOrderMaintenance();
  assert.equal(await statusOf(inProgress.id), "COMPLETED");
  assert.equal((await events(inProgress.id)).filter((e) => e.type === "auto_completed").length, 1);
  assert.ok(again.completed + again.expired >= 0);
});

/* --------------------------------------------- admin --------------------------------------------- */
test("admin orders: list filters, sorting, pagination, counts, validation, RBAC", { skip }, async () => {
  const w = await makeWorld();
  const w2 = await makeWorld();
  const o1 = await dbOrder(w, { status: "PENDING", scheduledAt: at(dayOf(3), "09:00"), total: 55 });
  const o2 = await dbOrder(w, { status: "CONFIRMED", scheduledAt: at(dayOf(6), "10:00"), total: 155, paymentStatus: "PAID" });
  const o3 = await dbOrder(w, { status: "CANCELLED", scheduledAt: at(dayOf(8), "10:00"), total: 25 });
  const o4 = await dbOrder(w2, { status: "PENDING", scheduledAt: at(dayOf(3), "09:00") });
  const pid = w.provider.account.id;
  const list = async (q: string) => { const r = await api.get(`/admin/orders?${q}`, admin.token); assert.equal(r.status, 200, `${q}: ${r.text}`); return r.json; };
  const ids = (r: any) => r.data.map((o: any) => o.id);

  const all = await list(`providerId=${pid}&sort=oldest`);
  assert.deepEqual(ids(all).sort(), [o1.id, o2.id, o3.id].sort());
  assert.deepEqual(all.meta.counts, { PENDING: 1, CONFIRMED: 1, IN_PROGRESS: 0, COMPLETED: 0, CANCELLED: 1, NO_SHOW: 0 });
  assert.equal(all.meta.total, 3);
  const first = all.data[0];
  assert.deepEqual(Object.keys(first).sort(), ["address", "amount", "assignedStaff", "cancelReason", "cancelledAt", "cancelledBy", "completedAt", "completionCodeRequired", "createdAt", "customer", "date", "durationMinutes", "endsAt", "id", "lateCancellation", "notes", "number", "paymentChannel", "paymentMethod", "paymentStatus", "pendingReschedule", "platformFee", "provider", "scheduledAt", "service", "slot", "startedAt", "status", "tax", "total", "travelFee", "updatedAt"].sort());

  assert.deepEqual(ids(await list(`providerId=${pid}&status=PENDING`)), [o1.id]);
  assert.deepEqual(ids(await list(`providerId=${pid}&status=PENDING,CANCELLED&sort=total_asc`)), [o3.id, o1.id]);
  const confirmedOnly = await list(`providerId=${pid}&status=CONFIRMED`);
  assert.equal(confirmedOnly.meta.counts.PENDING, 1, "counts ignore the status filter");
  assert.deepEqual(ids(await list(`providerId=${pid}&paymentStatus=PAID`)), [o2.id]);
  assert.deepEqual(ids(await list(`providerId=${pid}&sort=total_desc`)), [o2.id, o1.id, o3.id]);
  assert.deepEqual(ids(await list(`providerId=${pid}&sort=scheduled_desc`)), [o3.id, o2.id, o1.id]);
  assert.deepEqual(ids(await list(`providerId=${pid}&sort=scheduled_asc&limit=2&page=2`)), [o3.id]);
  assert.deepEqual(ids(await list(`providerId=${pid}&from=${dayOf(5)}&to=${dayOf(7)}`)), [o2.id]);
  assert.deepEqual(ids(await list(`providerId=${pid}&from=${dayOf(6)}&to=${dayOf(6)}`)), [o2.id], "from/to are inclusive days");
  assert.deepEqual(ids(await list(`customerId=${w.customer.account.id}&providerId=${pid}&sort=oldest`)).length, 3);
  assert.deepEqual(ids(await list(`serviceId=${w2.service.id}`)), [o4.id]);

  // search: number, customer name / e-mail, provider business name, service title
  assert.deepEqual(ids(await list(`search=${o2.number}`)), [o2.id]);
  assert.equal((await list(`search=${encodeURIComponent(w.customer.account.name)}&providerId=${pid}`)).meta.total, 3);
  assert.equal((await list(`search=${encodeURIComponent(w.customer.account.email)}`)).meta.total, 3);
  assert.equal((await list(`search=${encodeURIComponent(w.service.title)}`)).meta.total, 3);
  const biz = (await api.get("/provider/business", w.provider.token)).json.data.businessName as string;
  assert.equal((await list(`search=${encodeURIComponent(biz)}`)).meta.total, 3);
  assert.equal((await list("search=zzz-no-such-order-zzz")).meta.total, 0);

  // validation
  for (const bad of ["status=NOPE", "status=PENDING,NOPE", "sort=hack", "limit=0", "page=0", "x=1", "from=2026-13-01", "from=2026-12-10&to=2026-12-01", "providerId=bad", "paymentStatus=RICH"]) {
    assert.equal((await api.get(`/admin/orders?${bad}`, admin.token)).status, 400, bad);
  }

  // RBAC: customer/provider 403, support may view, finance may view; moderator has no Orders access
  assert.equal((await api.get("/admin/orders", w.customer.token)).status, 403);
  assert.equal((await api.get("/admin/orders", w.provider.token)).status, 403);
  assert.equal((await api.get("/admin/orders", (await createAdmin("moderator")).token)).status, 403);
  assert.equal((await api.get("/admin/orders", (await createAdmin("support")).token)).status, 200);
  assert.equal((await api.get("/admin/orders", (await createAdmin("finance")).token)).status, 200);
  assert.equal((await api.get(`/admin/orders/${o1.id}`, w.customer.token)).status, 403);
  assert.equal((await api.get("/admin/orders/not-a-uuid", admin.token)).status, 400);
  assert.equal((await api.get("/admin/orders/00000000-0000-4000-8000-000000000000", admin.token)).status, 404);
});

test("admin: force-cancel and internal notes are audited, notes stay private, RBAC", { skip }, async () => {
  const w = await makeWorld();
  const o = await dbOrder(w, { status: "CONFIRMED" });
  const support = await createAdmin("support");
  const finance = await createAdmin("finance");

  assert.equal((await api.post(`/admin/orders/${o.id}/cancel`, admin.token, {})).status, 400, "reason is required");
  assert.equal((await api.post(`/admin/orders/${o.id}/cancel`, admin.token, { reason: "ab" })).status, 400);
  assert.equal((await api.post(`/admin/orders/${o.id}/cancel`, admin.token, { reason: "ok reason", extra: 1 })).status, 400);
  assert.equal((await api.post(`/admin/orders/${o.id}/cancel`, w.provider.token, { reason: "Not an admin" })).status, 403);
  assert.equal((await api.post(`/admin/orders/${o.id}/cancel`, finance.token, { reason: "View only role" })).status, 403);
  assert.equal((await api.post(`/admin/orders/${o.id}/note`, finance.token, { note: "View only role" })).status, 403);
  assert.equal(await statusOf(o.id), "CONFIRMED");

  assert.equal((await api.post(`/admin/orders/${o.id}/note`, admin.token, {})).status, 400);
  const note = await api.post(`/admin/orders/${o.id}/note`, support.token, { note: "Customer called <b>twice</b>" });
  assert.equal(note.status, 201, note.text);
  const noteEvent = note.json.data.events.at(-1);
  assert.deepEqual([noteEvent.type, noteEvent.internal, noteEvent.note], ["admin_note", true, "Customer called twice"]);
  assert.equal(note.json.data.status, "CONFIRMED");
  // internal notes never reach the customer or the provider
  for (const t of [w.customer.token]) assert.ok((await api.get(`/me/orders/${o.id}`, t)).json.data.events.every((e: any) => e.type !== "admin_note"));
  assert.ok((await api.get(`/provider/orders/${o.id}`, w.provider.token)).json.data.events.every((e: any) => e.type !== "admin_note"));

  const cancelled = await api.post(`/admin/orders/${o.id}/cancel`, admin.token, { reason: "Fraud <script>x</script>suspected" });
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.json.data.status, "CANCELLED");
  assert.equal(cancelled.json.data.cancelledBy, "ADMIN");
  assert.equal(cancelled.json.data.cancelReason, "Fraud suspected");
  assert.equal((await api.post(`/admin/orders/${o.id}/cancel`, admin.token, { reason: "Again please" })).status, 409);
  // the customer sees why
  assert.equal((await api.get(`/me/orders/${o.id}`, w.customer.token)).json.data.cancelReason, "Fraud suspected");

  const logs = await api.get(`/admin/audit-logs?entityId=${o.id}`, admin.token);
  const keys = logs.json.data.map((l: any) => l.action).sort();
  assert.deepEqual(keys, ["order.cancelled", "order.note"]);
  const cancelLog = logs.json.data.find((l: any) => l.action === "order.cancelled");
  const detail = (await api.get(`/admin/audit-logs/${cancelLog.id}`, admin.token)).json.data;
  assert.equal(detail.category, "ORDER");
  assert.equal(detail.entityType, "Order");
  assert.deepEqual(detail.before, { status: "CONFIRMED" });
  assert.deepEqual(detail.after, { status: "CANCELLED", cancelReason: "Fraud suspected" });
  assert.equal(detail.entityLabel, o.number);
  // a failed (409) cancel is not audited
  assert.equal((await api.get(`/admin/audit-logs?entityId=${o.id}&action=order.cancelled`, admin.token)).json.meta.total, 1);
});

/* --------------------------------------- provider tools --------------------------------------- */
test("provider availability: validation, replace semantics, blocked dates CRUD and ownership", { skip }, async () => {
  const w = await makeWorld();
  const other = await makeWorld();
  const view = await api.get("/provider/calendar/availability", w.provider.token);
  assert.equal(view.status, 200);
  assert.equal(view.json.data.timezone, TZ);
  assert.equal(view.json.data.hours.Monday.from, "09:00");
  assert.deepEqual(view.json.data.override, {});
  assert.deepEqual(view.json.data.blockedDates, []);

  for (const bad of [{}, { override: { Funday: { open: true, from: "09:00", to: "10:00" } } }, { override: { Monday: { open: true, from: "10:00", to: "09:00" } } }, { override: { Monday: { open: true, from: "9am", to: "10:00" } } },
    { blockedDates: [{ date: "2026-02-31" }] }, { blockedDates: [{ date: dayOf(3) }, { date: dayOf(3) }] }, { blockedDates: [{ date: dayOf(-1) }] }, { hack: 1 }]) {
    assert.equal((await api.put("/provider/calendar/availability", w.provider.token, bad)).status, 400, JSON.stringify(bad));
  }

  const saved = await api.put("/provider/calendar/availability", w.provider.token, {
    override: { Monday: { open: true, from: "10:00", to: "12:00" } },
    blockedDates: [{ date: dayOf(10), reason: "<b>Holiday</b>" }, { date: dayOf(11) }],
  });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(saved.json.data.override, { Monday: { open: true, from: "10:00", to: "12:00" } });
  assert.equal(saved.json.data.hours.Monday.from, "10:00");
  assert.deepEqual(saved.json.data.blockedDates.map((b: any) => [b.date, b.reason]), [[dayOf(10), "Holiday"], [dayOf(11), ""]]);

  // only blockedDates sent → the override is untouched; blockedDates replaced
  const again = await api.put("/provider/calendar/availability", w.provider.token, { blockedDates: [{ date: dayOf(12) }] });
  assert.deepEqual(again.json.data.blockedDates.map((b: any) => b.date), [dayOf(12)]);
  assert.equal(again.json.data.override.Monday.from, "10:00");

  // single CRUD
  const add = await api.post("/provider/calendar/blocked-dates", w.provider.token, { date: dayOf(13), reason: "Trip" });
  assert.equal(add.status, 201);
  assert.equal((await api.post("/provider/calendar/blocked-dates", w.provider.token, { date: dayOf(13) })).status, 409);
  assert.equal((await api.post("/provider/calendar/blocked-dates", w.provider.token, { date: dayOf(-2) })).status, 400);
  assert.equal((await api.post("/provider/calendar/blocked-dates", w.provider.token, { date: "soon" })).status, 400);
  assert.equal((await api.del(`/provider/calendar/blocked-dates/${add.json.data.id}`, other.provider.token)).status, 404, "somebody else's date");
  assert.equal((await api.del(`/provider/calendar/blocked-dates/${add.json.data.id}`, w.provider.token)).status, 200);
  assert.equal((await api.del(`/provider/calendar/blocked-dates/${add.json.data.id}`, w.provider.token)).status, 404);
  assert.deepEqual((await api.get("/provider/calendar/availability", other.provider.token)).json.data.blockedDates, [], "isolated per provider");
});

test("provider calendar + admin bookings calendar: range, blocked dates, cancelled hidden, limits", { skip }, async () => {
  const w = await makeWorld();
  const a = await dbOrder(w, { status: "CONFIRMED", scheduledAt: at(dayOf(3), "09:00") });
  const b = await dbOrder(w, { status: "PENDING", scheduledAt: at(dayOf(4), "10:00") });
  await dbOrder(w, { status: "CANCELLED", scheduledAt: at(dayOf(4), "11:00") });
  await dbOrder(w, { status: "PENDING", scheduledAt: at(dayOf(40), "11:00") });
  await api.post("/provider/calendar/blocked-dates", w.provider.token, { date: dayOf(5), reason: "Off" });

  const q = `from=${dayOf(3)}&to=${dayOf(6)}`;
  const cal = await api.get(`/provider/calendar?${q}`, w.provider.token);
  assert.equal(cal.status, 200, cal.text);
  assert.deepEqual(cal.json.data.orders.map((o: any) => o.id), [a.id, b.id]);
  assert.deepEqual(cal.json.data.orders.map((o: any) => o.date), [dayOf(3), dayOf(4)]);
  assert.deepEqual(cal.json.data.blockedDates.map((x: any) => x.date), [dayOf(5)]);
  assert.equal(cal.json.data.timezone, TZ);
  assert.equal((await api.get(`/provider/calendar?from=${dayOf(3)}&to=${dayOf(3)}`, w.provider.token)).json.data.orders.length, 1);

  for (const bad of ["", `from=${dayOf(3)}`, `from=${dayOf(6)}&to=${dayOf(3)}`, `from=${dayOf(0)}&to=${dayOf(70)}`, "from=x&to=y", `${q}&y=1`]) assert.equal((await api.get(`/provider/calendar?${bad}`, w.provider.token)).status, 400, bad);

  const adm = await api.get(`/admin/bookings/calendar?${q}&providerId=${w.provider.account.id}`, admin.token);
  assert.equal(adm.status, 200, adm.text);
  assert.deepEqual(adm.json.data.orders.map((o: any) => o.id), [a.id, b.id]);
  assert.deepEqual(adm.json.data.blockedDates.map((x: any) => x.date), [dayOf(5)]);
  assert.equal((await api.get(`/admin/bookings/calendar?${q}&providerId=${w.provider.account.id}&status=PENDING`, admin.token)).json.data.orders.length, 1);
  assert.ok((await api.get(`/admin/bookings/calendar?${q}`, admin.token)).json.data.orders.length >= 2, "without providerId: every provider");
  for (const bad of [`${q}&status=CANCELLED`, `${q}&providerId=x`, "from=2026-12-01"]) assert.equal((await api.get(`/admin/bookings/calendar?${bad}`, admin.token)).status, 400, bad);
  assert.equal((await api.get(`/admin/bookings/calendar?${q}`, w.provider.token)).status, 403);
});

test("assign staff: own active staff only, no overlapping jobs, timeline event", { skip }, async () => {
  const w = await makeWorld();
  const other = await makeWorld();
  const staff = (await api.post("/provider/staff", w.provider.token, { name: "Rahim Tech", role: "TECHNICIAN" })).json.data;
  const away = (await api.post("/provider/staff", w.provider.token, { name: "Karim Away", role: "CLEANER", status: "ON_LEAVE" })).json.data;
  const foreign = (await api.post("/provider/staff", other.provider.token, { name: "Foreign", role: "CLEANER" })).json.data;
  const o1 = await dbOrder(w, { status: "CONFIRMED", scheduledAt: at(dayOf(3), "09:00") });
  const o2 = await dbOrder(w, { status: "CONFIRMED", scheduledAt: at(dayOf(3), "09:30") });
  const done = await dbOrder(w, { status: "COMPLETED" });

  assert.equal((await api.post(`/provider/orders/${o1.id}/assign-staff`, w.provider.token, {})).status, 400);
  assert.equal((await api.post(`/provider/orders/${o1.id}/assign-staff`, w.provider.token, { staffId: "x" })).status, 400);
  assert.equal((await api.post(`/provider/orders/${o1.id}/assign-staff`, w.provider.token, { staffId: foreign.id })).status, 404, "another business's staff");
  assert.equal((await api.post(`/provider/orders/${o1.id}/assign-staff`, w.provider.token, { staffId: away.id })).status, 409, "on leave");
  assert.equal((await api.post(`/provider/orders/${done.id}/assign-staff`, w.provider.token, { staffId: staff.id })).status, 409, "finished order");

  const ok = await api.post(`/provider/orders/${o1.id}/assign-staff`, w.provider.token, { staffId: staff.id });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.data.assignedStaff.name, "Rahim Tech");
  assert.equal(ok.json.data.events.at(-1).type, "staff_assigned");
  assert.equal(ok.json.data.status, "CONFIRMED");
  assert.equal((await api.post(`/provider/orders/${o2.id}/assign-staff`, w.provider.token, { staffId: staff.id })).status, 409, "overlaps o1");
  const cleared = await api.post(`/provider/orders/${o1.id}/assign-staff`, w.provider.token, { staffId: null });
  assert.equal(cleared.json.data.assignedStaff, null);
  assert.equal((await api.post(`/provider/orders/${o2.id}/assign-staff`, w.provider.token, { staffId: staff.id })).status, 200);

  // staff count is capacity: one active staff member → still one job at a time
  assert.equal((await slotsOf(w.service.id, dayOf(8))).length, 4);
  await api.post("/provider/staff", w.provider.token, { name: "Second Tech", role: "TECHNICIAN" });
  const date = dayOf(9);
  await bookSlot(w, date, 0);
  const second = await extraCustomer(w);
  await bookSlot(w, date, 0, second as never, second.address.id); // capacity 2 → the same slot can be booked twice
  const third = await extraCustomer(w);
  assert.equal((await book(w, (await slotsOf(w.service.id, date))[0]!.start, {}, third as never, third.address.id)).status, 409, "…but not three times");
});

/* ------------------------------------------- legacy ------------------------------------------- */
test("legacy /order endpoints keep working (same payloads, state machine underneath)", { skip }, async () => {
  const w = await makeWorld();
  const created = await api.post("/order", w.customer.token, { serviceId: w.service.id });
  assert.equal(created.status, 201, created.text);
  const o = created.json.data;
  assert.deepEqual([o.customerId, o.serviceId, o.status, o.service.id], [w.customer.account.id, w.service.id, "PENDING", w.service.id]);
  assert.equal(o.providerId, w.provider.account.id);
  assert.match(o.number, /^ORD-\d+$/);
  assert.equal(o.scheduledAt, null);
  assert.equal(Number(o.total), 50 + 0 + 5, "price + platform fee snapshot");
  assert.equal((await events(o.id)).length, 1);

  const mine = await api.get("/order/my-orders", w.customer.token);
  assert.deepEqual(mine.json.data.map((x: any) => x.id), [o.id]);
  assert.equal(mine.json.data[0].service.id, w.service.id);
  const detail = await api.get(`/order/${o.id}`, w.customer.token);
  assert.equal(detail.json.data.customer.email, w.customer.account.email);
  assert.equal((await api.get(`/order/${o.id}`, w.provider.token)).status, 200);
  assert.equal((await api.get(`/order/${o.id}`, admin.token)).status, 200);

  const prov = await api.get("/order/provider-orders", w.provider.token);
  assert.deepEqual(prov.json.data.map((x: any) => x.id), [o.id]);
  assert.equal((await api.patch(`/order/${o.id}/status`, w.provider.token, { status: "PENDING" })).status, 409, "illegal for the state machine");
  assert.equal((await api.patch(`/order/${o.id}/status`, w.provider.token, { status: "NO_SHOW" })).status, 400);
  assert.equal((await api.patch(`/order/${o.id}/status`, w.provider.token, { status: "COMPLETED" })).status, 409, "pending → completed");
  assert.equal((await api.patch(`/order/${o.id}/status`, w.provider.token, { status: "CONFIRMED" })).json.data.status, "CONFIRMED");
  assert.equal((await api.patch(`/order/${o.id}/status`, w.provider.token, { status: "IN_PROGRESS" })).json.data.status, "IN_PROGRESS");
  assert.equal((await api.patch(`/order/${o.id}/status`, w.provider.token, { status: "COMPLETED" })).json.data.status, "COMPLETED");
  assert.equal((await api.patch(`/order/${o.id}/cancel`, w.customer.token)).status, 409);
  assert.deepEqual((await events(o.id)).map((e) => e.type), ["created", "confirmed", "started", "completed"]);

  const second = (await api.post("/order", w.customer.token, { serviceId: w.service.id })).json.data;
  const cancelled = await api.patch(`/order/${second.id}/cancel`, w.customer.token);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.data.status, "CANCELLED");
  assert.equal((await api.post("/order", w.customer.token, { serviceId: "00000000-0000-4000-8000-000000000000" })).status, 404);
  assert.equal((await api.post("/order", w.customer.token, {})).status, 400);
});

test("order numbers are unique and sequential-looking under parallel creation", { skip }, async () => {
  const w = await makeWorld();
  const rows = await Promise.all(Array.from({ length: 12 }, () => api.post("/order", w.customer.token, { serviceId: w.service.id })));
  assert.ok(rows.every((r) => r.status === 201));
  const numbers = rows.map((r) => r.json.data.number as string);
  assert.equal(new Set(numbers).size, 12);
  assert.ok(numbers.every((n) => /^ORD-\d{5,}$/.test(n)));
});
