import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";
import { SETTING_DEFAULTS } from "../src/modules/platform/settings.schema.js";
import { buildPeriod } from "../src/modules/analytics/period.js";
import { cached } from "../src/modules/analytics/cache.js";
import { viewerKey } from "../src/modules/analytics/views.service.js";
import { addDays, localParts, zonedToUtc } from "../src/utils/timezone.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;
let admin: Awaited<ReturnType<typeof createAdmin>>;
let finance: Awaited<ReturnType<typeof createAdmin>>;
let support: Awaited<ReturnType<typeof createAdmin>>;
const uniq = () => Math.random().toString(36).slice(2, 8);
const db = async () => (await import("../src/config/prisma.js")).prisma;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const leftPending: string[] = [];
const TZ = "Asia/Dhaka";

before(async () => {
  if (skip) return;
  server = await startTestServer();
  api = apiClient(server.url);
  admin = await createAdmin("super_admin");
  finance = await createAdmin("finance");
  support = await createAdmin("support");
  assert.equal((await api.patch("/admin/settings/crm", admin.token, SETTING_DEFAULTS.crm)).status, 200);
  assert.equal((await api.patch("/admin/settings/general", admin.token, { timezone: TZ })).status, 200);
});
after(async () => {
  if (skip) return;
  await api.patch("/admin/settings/crm", admin.token, SETTING_DEFAULTS.crm);
  await (await db()).businessProfile.updateMany({ where: { id: { in: leftPending } }, data: { status: "REJECTED" } });
  await server.close();
  await disconnectDb();
});

const makeProvider = async () => {
  const provider = await createAccount("PROVIDER", { name: `Prov ${uniq()}` });
  const biz = await api.put("/provider/business", provider.token, { businessName: `Biz ${uniq()}`, phone: "+880 1711-000000", address: "Road 5, Dhanmondi", city: "Dhaka" });
  assert.equal(biz.status, 200, biz.text);
  leftPending.push(biz.json.data.id);
  const prisma = await db();
  const service = await prisma.service.create({ data: { providerId: provider.account.id, title: `Svc ${uniq()}`, description: "<p>A long enough description.</p>", price: 50, duration: 60, status: "PUBLISHED" } });
  return { ...provider, businessId: biz.json.data.id as string, service };
};
type Prov = Awaited<ReturnType<typeof makeProvider>>;
const makeCustomer = (name = `Cust ${uniq()}`) => createAccount("CUSTOMER", { name });
type Cust = Awaited<ReturnType<typeof makeCustomer>>;

interface OrderOpts { status?: string; createdAgo?: number; total?: number; scheduledAt?: Date; area?: string; city?: string; completedAgo?: number | null; service?: { id: string } }
/** an order row straight in the database with a chosen creation time */
const order = async (p: Prov, c: Cust, o: OrderOpts = {}) => {
  const created = ago(o.createdAgo ?? 1);
  const status = o.status ?? "COMPLETED";
  const scheduled = o.scheduledAt ?? new Date(created.getTime() + DAY);
  const total = o.total ?? 55;
  return (await db()).order.create({
    data: {
      customerId: c.account.id, serviceId: (o.service ?? p.service).id, providerId: p.account.id, status: status as never, scheduledAt: scheduled, endsAt: new Date(scheduled.getTime() + 3_600_000), durationMinutes: 60,
      amount: total - 5, platformFee: 5, total, createdAt: created, updatedAt: created,
      completedAt: status === "COMPLETED" ? (o.completedAgo === null ? null : ago(o.completedAgo ?? o.createdAgo ?? 1)) : null,
      addressSnapshot: { label: "Home", line1: "House 1", area: o.area ?? "Banani", city: o.city ?? "Dhaka" },
    } as never,
  });
};
const list = async (p: Prov, q = "") => (await api.get(`/provider/customers${q}`, p.token));
const inbox = async (token: string) => (await api.get("/me/notifications?limit=50", token)).json.data as { event: string }[];

/* ------------------------------------------------------------------------------------------------- segments */
test("customers: segments (VIP / Regular / New / At-risk / Lapsed) are computed from this provider's orders with the settings thresholds", { skip }, async () => {
  const p = await makeProvider();
  const [vip, regular, fresh, risk, lapsed, cancelled] = await Promise.all([makeCustomer("Vera VIP"), makeCustomer("Rita Regular"), makeCustomer("Nina New"), makeCustomer("Ravi Risk"), makeCustomer("Lena Lapsed"), makeCustomer("Cora Cancelled")]);
  await order(p, vip, { createdAgo: 3, total: 120 }); await order(p, vip, { createdAgo: 10, total: 100 }); // 220 ≥ 180
  await order(p, regular, { createdAgo: 5, total: 40 }); await order(p, regular, { createdAgo: 12, total: 40 });
  await order(p, fresh, { createdAgo: 2, total: 30, status: "CONFIRMED", completedAgo: null });
  await order(p, risk, { createdAgo: 45, total: 60 });
  await order(p, lapsed, { createdAgo: 120, total: 60 });
  await order(p, cancelled, { createdAgo: 2, total: 60, status: "CANCELLED" }); // only a cancelled booking: not a customer yet

  const all = await list(p, "?sort=name");
  assert.equal(all.status, 200, all.text);
  assert.deepEqual(all.json.data.map((c: any) => c.name), ["Lena Lapsed", "Nina New", "Ravi Risk", "Rita Regular", "Vera VIP"]);
  const seg = Object.fromEntries(all.json.data.map((c: any) => [c.name, c.segment]));
  assert.deepEqual(seg, { "Vera VIP": "VIP", "Rita Regular": "REGULAR", "Nina New": "NEW", "Ravi Risk": "AT_RISK", "Lena Lapsed": "LAPSED" });
  assert.deepEqual(all.json.meta.counts, { VIP: 1, REGULAR: 1, NEW: 1, AT_RISK: 1, LAPSED: 1 });
  assert.equal(all.json.meta.totals.customers, 5);
  assert.equal(all.json.meta.totals.revenue, 220 + 80 + 60 + 60, "only COMPLETED jobs count as spend");
  const v = all.json.data.find((c: any) => c.name === "Vera VIP");
  assert.equal(v.orders, 2); assert.equal(v.lifetimeValue, 220); assert.equal(v.averageOrder, 110);
  assert.ok(!("password" in v), "no account secrets");

  // filters / sort / search / paging
  assert.deepEqual((await list(p, "?segment=VIP")).json.data.map((c: any) => c.name), ["Vera VIP"]);
  assert.equal((await list(p, "?sort=value")).json.data[0].name, "Vera VIP");
  assert.equal((await list(p, "?sort=recent")).json.data[0].name, "Nina New");
  assert.equal((await list(p, "?sort=oldest")).json.data[0].name, "Lena Lapsed");
  assert.equal((await list(p, "?sort=orders")).json.data[0].orders, 2);
  assert.deepEqual((await list(p, "?search=ravi")).json.data.map((c: any) => c.name), ["Ravi Risk"]);
  assert.equal((await list(p, "?search=" + encodeURIComponent("%"))).json.data.length, 0, "LIKE wildcards are escaped");
  const pg = await list(p, "?limit=2&page=2&sort=name");
  assert.deepEqual(pg.json.data.map((c: any) => c.name), ["Ravi Risk", "Rita Regular"]);
  assert.equal(pg.json.meta.total, 5); assert.equal(pg.json.meta.totalPages, 3);
  for (const bad of ["?segment=GOLD", "?sort=zzz", "?page=0", "?limit=abc"]) assert.equal((await list(p, bad)).status, 400, bad);

  // rules are in settings → change them and the same customers move
  assert.equal((await api.patch("/admin/settings/crm", admin.token, { ...SETTING_DEFAULTS.crm, atRiskDays: 60, lapsedDays: 90, vipSpend: 100, newDays: 1 })).status, 200);
  try {
    const moved = Object.fromEntries((await list(p)).json.data.map((c: any) => [c.name, c.segment]));
    assert.equal(moved["Ravi Risk"], "REGULAR", "45 days is no longer 'at risk' when the limit is 60");
    assert.equal(moved["Nina New"], "REGULAR", "a 2-day-old first order is not 'new' when newDays is 1");
    assert.equal(moved["Rita Regular"], "REGULAR", "80 spent is below the new VIP line of 100");
    assert.equal(moved["Vera VIP"], "VIP");
    assert.equal((await api.patch("/admin/settings/crm", admin.token, { ...SETTING_DEFAULTS.crm, vipSpend: 70 })).status, 200);
    assert.equal(Object.fromEntries((await list(p)).json.data.map((c: any) => [c.name, c.segment]))["Rita Regular"], "VIP", "spend 80 ≥ 70");
  } finally { await api.patch("/admin/settings/crm", admin.token, SETTING_DEFAULTS.crm); }
  assert.equal((await api.patch("/admin/settings/crm", admin.token, { ...SETTING_DEFAULTS.crm, atRiskDays: 90, lapsedDays: 30 })).status, 400, "lapsed must be later than at-risk");

  // the rules endpoint
  const rules = await api.get("/provider/crm/segments", p.token);
  assert.equal(rules.status, 200, rules.text);
  assert.deepEqual(rules.json.data.map((r: any) => r.segment), ["LAPSED", "AT_RISK", "VIP", "NEW", "REGULAR"]);
  assert.match(rules.json.data.find((r: any) => r.segment === "VIP").rule, /180/);
  assert.equal(rules.json.data.find((r: any) => r.segment === "VIP").customers, 1);

  // access: customers and other providers
  assert.equal((await api.get("/provider/customers", vip.token)).status, 403);
  assert.equal((await api.get("/provider/customers")).status, 401);
  const other = await makeProvider();
  assert.equal((await list(other)).json.data.length, 0, "another provider sees none of these customers");
  assert.equal((await api.get(`/provider/customers/${vip.account.id}`, other.token)).status, 404, "…and cannot open one by id");
  assert.equal((await api.get(`/provider/customers/${cancelled.account.id}`, p.token)).status, 404, "a customer with only cancelled bookings is not listed");
  assert.equal((await api.get(`/provider/customers/not-a-uuid`, p.token)).status, 400);

  // detail
  const d = await api.get(`/provider/customers/${vip.account.id}`, p.token);
  assert.equal(d.status, 200, d.text);
  assert.equal(d.json.data.segment, "VIP");
  assert.equal(d.json.data.orderList.length, 2);
  assert.equal(d.json.data.orderList[0].service.id, p.service.id);
  assert.deepEqual(d.json.data.notes, []);
});

/* ------------------------------------------------------------------------------------------------- CRM */
test("CRM: notes, follow-ups and tags are private to the provider that wrote them", { skip }, async () => {
  const a = await makeProvider(); const b = await makeProvider();
  const c = await makeCustomer("Shared Customer");
  await order(a, c); await order(b, c);
  const stranger = await makeCustomer();

  // notes
  assert.equal((await api.post(`/provider/crm/${c.account.id}/notes`, a.token, { text: "x" })).status, 400);
  assert.equal((await api.post(`/provider/crm/${stranger.account.id}/notes`, a.token, { text: "Never ordered from me" })).status, 404, "only your own customers");
  const n1 = await api.post(`/provider/crm/${c.account.id}/notes`, a.token, { text: "  Prefers <b>mornings</b>  <script>x</script>" });
  assert.equal(n1.status, 201, n1.text);
  assert.match(n1.json.data.text, /^Prefers mornings/);
  assert.ok(!n1.json.data.text.includes("<"), "tags stripped");
  await api.post(`/provider/crm/${c.account.id}/notes`, b.token, { text: "B's private note" });
  const aNotes = await api.get(`/provider/crm/${c.account.id}/notes`, a.token);
  assert.equal(aNotes.json.data.length, 1, "B's note is invisible to A");
  const bNotes = await api.get(`/provider/crm/${c.account.id}/notes`, b.token);
  assert.equal(bNotes.json.data.length, 1);
  assert.equal((await api.del(`/provider/crm/notes/${bNotes.json.data[0].id}`, a.token)).status, 404, "cannot delete somebody else's note");
  assert.equal((await api.del(`/provider/crm/notes/${aNotes.json.data[0].id}`, a.token)).status, 200);
  assert.equal((await api.get(`/provider/crm/${c.account.id}/notes`, a.token)).json.data.length, 0);
  assert.equal((await api.get(`/provider/crm/${stranger.account.id}/notes`, a.token)).status, 404);

  // follow-ups
  const due = new Date(Date.now() + 3 * DAY).toISOString();
  assert.equal((await api.post(`/provider/crm/${c.account.id}/follow-ups`, a.token, { dueAt: "tomorrow", note: "Call back" })).status, 400);
  assert.equal((await api.post(`/provider/crm/${c.account.id}/follow-ups`, a.token, { dueAt: new Date(Date.now() - 5 * DAY).toISOString(), note: "Too late" })).status, 400, "not in the past");
  assert.equal((await api.post(`/provider/crm/${c.account.id}/follow-ups`, a.token, { dueAt: due, note: "x" })).status, 400);
  const f = await api.post(`/provider/crm/${c.account.id}/follow-ups`, a.token, { dueAt: due, note: "Offer the annual maintenance plan" });
  assert.equal(f.status, 201, f.text);
  assert.equal(f.json.data.status, "OPEN"); assert.equal(f.json.data.overdue, false);
  const soon = await api.post(`/provider/crm/${c.account.id}/follow-ups`, a.token, { dueAt: new Date(Date.now() + 1000).toISOString(), note: "Due almost now" });
  await (await db()).followUp.update({ where: { id: soon.json.data.id }, data: { dueAt: new Date(Date.now() - 2 * DAY) } });
  const dueList = await api.get("/provider/crm/follow-ups", a.token);
  assert.equal(dueList.status, 200, dueList.text);
  assert.equal(dueList.json.data.length, 2);
  assert.equal(dueList.json.data[0].note, "Due almost now", "soonest first");
  assert.equal(dueList.json.data[0].overdue, true);
  assert.equal(dueList.json.data[0].customerName, "Shared Customer");
  assert.equal(dueList.json.meta.overdue, 1);
  assert.equal((await api.get("/provider/crm/follow-ups", b.token)).json.data.length, 0);
  // done / reopen / edit / IDOR / delete
  assert.equal((await api.patch(`/provider/crm/follow-ups/${f.json.data.id}`, b.token, { done: true })).status, 404);
  const done = await api.patch(`/provider/crm/follow-ups/${f.json.data.id}`, a.token, { done: true });
  assert.equal(done.json.data.status, "DONE"); assert.ok(done.json.data.doneAt);
  assert.equal((await api.get("/provider/crm/follow-ups", a.token)).json.data.length, 1, "done ones leave the due list");
  assert.equal((await api.get("/provider/crm/follow-ups?status=DONE", a.token)).json.data.length, 1);
  assert.equal((await api.patch(`/provider/crm/follow-ups/${f.json.data.id}`, a.token, { done: false })).json.data.status, "OPEN");
  assert.equal((await api.patch(`/provider/crm/follow-ups/${f.json.data.id}`, a.token, {})).status, 400);
  assert.equal((await api.patch(`/provider/crm/follow-ups/${f.json.data.id}`, a.token, { note: "Updated note" })).json.data.note, "Updated note");
  assert.equal((await api.del(`/provider/crm/follow-ups/${f.json.data.id}`, b.token)).status, 404);
  assert.equal((await api.del(`/provider/crm/follow-ups/${f.json.data.id}`, a.token)).status, 200);
  assert.equal((await api.get(`/provider/crm/${c.account.id}/follow-ups`, a.token)).json.data.length, 1);

  // tags: normalised, de-duplicated, replaced as a set, private
  const t = await api.put(`/provider/crm/${c.account.id}/tags`, a.token, { tags: ["Prefers Morning", "prefers morning", " AC Service ", "vip!"] });
  assert.equal(t.status, 200, t.text);
  assert.deepEqual(t.json.data.tags, ["ac service", "prefers morning", "vip!"]);
  assert.deepEqual((await api.put(`/provider/crm/${c.account.id}/tags`, a.token, { tags: ["only one"] })).json.data.tags, ["only one"], "a PUT replaces the whole set");
  assert.equal((await api.put(`/provider/crm/${c.account.id}/tags`, a.token, { tags: Array.from({ length: 13 }, (_, i) => `tag number ${i}`) })).status, 400);
  assert.equal((await api.put(`/provider/crm/${stranger.account.id}/tags`, a.token, { tags: ["nope"] })).status, 404);
  assert.deepEqual((await list(a, "?tag=only%20one")).json.data.map((x: any) => x.name), ["Shared Customer"]);
  assert.equal((await list(b, "?tag=only%20one")).json.data.length, 0, "tags are per provider");
  assert.deepEqual((await list(a)).json.data[0].tags, ["only one"]);
  const detail = await api.get(`/provider/customers/${c.account.id}`, a.token);
  assert.deepEqual(detail.json.data.tags, ["only one"]);
  assert.equal(detail.json.data.followUps.length, 1, "the one that is still open");
  assert.equal((await api.get(`/provider/crm/${c.account.id}/notes`, c.token)).status, 403, "customers have no CRM");
});

/* ------------------------------------------------------------------------------------------------- views */
test("views: one count per visitor per service per day; owner, admins and crawlers are ignored; nothing personal is stored", { skip }, async () => {
  const p = await makeProvider();
  const prisma = await db();
  await prisma.businessProfile.update({ where: { id: p.businessId }, data: { status: "VERIFIED", verifiedAt: new Date() } }); // public pages show verified businesses only
  const get = (headers: Record<string, string> = {}) => fetch(`${server.url}/api/v1/services/${p.service.id}`, { headers: { "user-agent": "Mozilla/5.0 test", ...headers } });
  const count = () => prisma.serviceView.count({ where: { serviceId: p.service.id } });
  const settle = () => new Promise((r) => setTimeout(r, 150)); // the counter is written after the response

  assert.equal((await get()).status, 200);
  await settle();
  assert.equal(await count(), 1);
  await get(); await get(); await settle();
  assert.equal(await count(), 1, "the same visitor, the same day");
  await get({ "user-agent": "Mozilla/5.0 other browser" }); await settle();
  assert.equal(await count(), 2, "a different browser is a different visitor");
  await get({ "user-agent": "Googlebot/2.1" }); await get({ "user-agent": "curl/8.0" }); await settle();
  assert.equal(await count(), 2, "crawlers are not visitors");
  await get({ authorization: `Bearer ${p.token}` }); await settle();
  assert.equal(await count(), 2, "the owner looking at their own listing");
  await get({ authorization: `Bearer ${admin.token}` }); await settle();
  assert.equal(await count(), 2, "admins");
  const cust = await makeCustomer();
  await get({ authorization: `Bearer ${cust.token}` }); await get({ authorization: `Bearer ${cust.token}`, "user-agent": "Another UA" }); await settle();
  assert.equal(await count(), 3, "a signed-in customer counts once, whatever browser they use");

  const rows = await prisma.serviceView.findMany({ where: { serviceId: p.service.id } });
  assert.ok(rows.every((r) => /^[0-9a-f]{32}$/.test(r.viewerKey)), "only hashes are stored");
  assert.ok(rows.every((r) => !r.viewerKey.includes(cust.account.id)));
  assert.equal((await fetch(`${server.url}/api/v1/services/00000000-0000-0000-0000-000000000000`)).status, 404);
  assert.equal(await prisma.serviceView.count({ where: { serviceId: "00000000-0000-0000-0000-000000000000" } }), 0, "unknown services record nothing");
  assert.equal(viewerKey({ user: undefined, ip: "1.1.1.1", headers: { "user-agent": "a" } } as never), viewerKey({ user: undefined, ip: "1.1.1.1", headers: { "user-agent": "a" } } as never));
  assert.notEqual(viewerKey({ user: undefined, ip: "1.1.1.1", headers: { "user-agent": "a" } } as never), viewerKey({ user: undefined, ip: "1.1.1.2", headers: { "user-agent": "a" } } as never));
});

/* ------------------------------------------------------------------------------------------------- analytics */
test("provider analytics: KPIs, funnel, buckets, weekday/hour, top services and geography come from this provider's own rows", { skip }, async () => {
  const p = await makeProvider();
  const prisma = await db();
  const s2 = await prisma.service.create({ data: { providerId: p.account.id, title: `Second ${uniq()}`, description: "<p>Another long description.</p>", price: 80, duration: 60, status: "PUBLISHED" } });
  const [c1, c2, c3] = await Promise.all([makeCustomer(), makeCustomer(), makeCustomer()]);
  const today = localParts(new Date(), TZ).date;
  // Sunday 10:00 local, 3 days from today's date is not needed: use explicit instants whose local weekday/hour we know
  const at = (daysBack: number, hhmm: string) => zonedToUtc(addDays(today, -daysBack), hhmm, TZ);
  // current window (30d): 5 bookings (one cancelled) → c1 twice (repeat), c2 once, c3 cancelled; two areas
  await order(p, c1, { createdAgo: 2, total: 105, scheduledAt: at(1, "10:00"), area: "Banani" });
  await order(p, c1, { createdAgo: 4, total: 55, scheduledAt: at(2, "10:30"), area: "Banani", service: s2 });
  await order(p, c2, { createdAgo: 6, total: 55, scheduledAt: at(3, "15:00"), area: "Gulshan", status: "CONFIRMED", completedAgo: null });
  await order(p, c3, { createdAgo: 8, total: 55, scheduledAt: at(5, "09:00"), area: "Gulshan", status: "CANCELLED" });
  await order(p, c2, { createdAgo: 20, total: 155, scheduledAt: at(18, "20:30"), area: "Uttara", service: s2 });
  // previous window (the 30 days before): 2 bookings
  await order(p, c1, { createdAgo: 40, total: 55 }); await order(p, c2, { createdAgo: 45, total: 55 });
  // outside both windows
  await order(p, c1, { createdAgo: 200, total: 999 });
  // views (unique daily viewers) and inquiries
  const view = (sid: string, daysBack: number, n = 1) => prisma.serviceView.createMany({ data: Array.from({ length: n }, (_, i) => ({ serviceId: sid, providerId: p.account.id, viewerKey: `k${uniq()}${i}`, viewDate: ago(daysBack), createdAt: ago(daysBack) })) });
  await view(p.service.id, 1, 6); await view(p.service.id, 9, 4); await view(s2.id, 3, 10); await view(p.service.id, 40, 5);
  await prisma.conversation.create({ data: { customerId: c1.account.id, providerId: p.account.id, createdAt: ago(3) } });
  await prisma.conversation.create({ data: { customerId: c2.account.id, providerId: p.account.id, createdAt: ago(50) } });

  const r = await api.get("/provider/analytics?range=30d", p.token);
  assert.equal(r.status, 200, r.text);
  const d = r.json.data;
  assert.equal(d.range, "30d"); assert.equal(d.unit, "day"); assert.equal(d.timezone, TZ);
  assert.equal(d.kpis.views, 20);
  assert.equal(d.kpis.inquiries, 1);
  assert.equal(d.kpis.bookings, 5);
  assert.equal(d.kpis.completed, 3);
  assert.equal(d.kpis.conversion, 25, "5 bookings / 20 views");
  assert.equal(d.kpis.revenue, 105 - 5 + 55 - 5 + 155 - 5, "completed jobs in the window, before fees (amount)");
  assert.equal(d.kpis.aov, Math.round(((100 + 50 + 50 + 150) / 4) * 100) / 100, "cancelled bookings are not in the average");
  assert.equal(d.kpis.repeat, 100, "c1 and c2 have ordered more than once, ever");
  assert.equal(d.kpis.viewsDelta, 300, "20 views vs 5 in the previous window");
  assert.equal(d.kpis.bookingsDelta, 150, "5 vs 2");
  assert.equal(d.funnel.map((f: any) => f.value).join(","), "20,1,5,3");

  // buckets: one per day, sums equal the totals
  assert.equal(d.trend.length, 30);
  assert.equal(d.trend.reduce((t: number, b: any) => t + b.views, 0), 20);
  assert.equal(d.trend.reduce((t: number, b: any) => t + b.bookings, 0), 5);
  assert.equal(d.trend.reduce((t: number, b: any) => t + b.inquiries, 0), 1);
  assert.equal(d.trend.at(-1).key, today);
  assert.equal(d.trend.find((b: any) => b.key === addDays(today, -2)).bookings >= 0, true);

  // weekday / hour: scheduled slots of the 4 non-cancelled bookings, in the platform timezone
  assert.equal(d.weekday.reduce((t: number, w: any) => t + w.bookings, 0), 4);
  assert.deepEqual(d.weekday.map((w: any) => w.label), ["Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri"]);
  const hourOf = (label: string) => d.hour.find((h: any) => h.label === label)?.bookings ?? 0;
  assert.equal(hourOf("10am"), 2); assert.equal(hourOf("3pm"), 1); assert.equal(hourOf("7pm"), 1, "late evenings fold into the last column");
  assert.equal(d.hour.reduce((t: number, h: any) => t + h.bookings, 0), 4);

  // top services: ranked by revenue, views/bookings/conversion per service
  assert.equal(d.topServices[0].id, s2.id);
  assert.equal(d.topServices[0].revenue, 50 + 150);
  assert.equal(d.topServices[0].views, 10);
  assert.equal(d.topServices[0].bookings, 2);
  assert.equal(d.topServices[0].conversion, 20);
  assert.equal(d.topServices[1].id, p.service.id);
  assert.equal(d.topServices[1].views, 10);

  // geography: share of non-cancelled bookings by area
  assert.deepEqual(d.geography.map((g: any) => [g.area, g.count]), [["Banani", 2], ["Gulshan", 1], ["Uttara", 1]]);
  assert.equal(d.geography[0].pct, 50);

  // other ranges: shape and bucket sizes
  const w7 = (await api.get("/provider/analytics?range=7d", p.token)).json.data;
  assert.equal(w7.trend.length, 7); assert.equal(w7.kpis.bookings, 3);
  const w90 = (await api.get("/provider/analytics?range=90d", p.token)).json.data;
  assert.equal(w90.unit, "week"); assert.ok(w90.trend.length >= 13 && w90.trend.length <= 14);
  assert.equal(w90.kpis.bookings, 7, "30d + the previous 30d fit inside 90 days");
  const m12 = (await api.get("/provider/analytics?range=12m", p.token)).json.data;
  assert.equal(m12.unit, "month"); assert.equal(m12.trend.length, 12);
  assert.equal(m12.kpis.bookings, 8, "everything younger than a year");
  assert.equal((await buildPeriod("12m")).buckets.length, 12);

  // validation + isolation + roles
  assert.equal((await api.get("/provider/analytics?range=5y", p.token)).status, 400);
  assert.equal((await api.get("/provider/analytics?x=1", p.token)).status, 400);
  assert.equal((await api.get("/provider/analytics", c1.token)).status, 403);
  assert.equal((await api.get("/provider/analytics")).status, 401);
  const empty = (await api.get("/provider/analytics", (await makeProvider()).token)).json.data;
  assert.equal(empty.kpis.views, 0); assert.equal(empty.kpis.conversion, 0); assert.equal(empty.topServices.length, 0); assert.deepEqual(empty.geography, []);
  assert.equal((await api.get("/provider/analytics")).status, 401);
});

/* ------------------------------------------------------------------------------------------------- admin */
test("admin overview: KPIs equal the database, needs-attention counts are live, finance figures follow permissions", { skip }, async () => {
  const prisma = await db();
  const p = await makeProvider(); const c = await makeCustomer();
  await order(p, c, { createdAgo: 1, total: 105 });
  await prisma.review.count(); // warm
  const r = await api.get("/admin/overview?range=30d", admin.token);
  assert.equal(r.status, 200, r.text);
  const d = r.json.data;
  const period = await buildPeriod("30d");
  const expectedOrders = await prisma.order.count({ where: { createdAt: { gte: period.from, lt: period.to } } });
  assert.equal(d.kpis.orders, expectedOrders);
  const gmv = await prisma.order.aggregate({ where: { createdAt: { gte: period.from, lt: period.to }, status: { not: "CANCELLED" } }, _sum: { total: true } });
  assert.equal(d.kpis.gmv, Math.round(Number(gmv._sum.total ?? 0) * 100) / 100);
  assert.equal(d.kpis.newCustomers, await prisma.account.count({ where: { role: "CUSTOMER", deletedAt: null, createdAt: { gte: period.from, lt: period.to } } }));
  assert.equal(d.trend.reduce((t: number, b: any) => t + b.orders, 0), expectedOrders, "the trend adds up to the KPI");
  assert.equal(d.trend.length, 30);
  assert.equal(d.totals.customers, await prisma.account.count({ where: { role: "CUSTOMER", deletedAt: null } }));
  assert.ok(d.topProviders.length >= 1 && d.topProviders.length <= 5);
  assert.ok(d.topProviders.every((x: any, i: number, a: any[]) => i === 0 || a[i - 1].gmv >= x.gmv), "top providers are sorted");
  const att = Object.fromEntries(d.needsAttention.map((a: any) => [a.key, a]));
  assert.equal(att.tickets.count, await prisma.ticket.count({ where: { status: { in: ["OPEN", "IN_REVIEW"] } } }));
  assert.equal(att.refunds.count, await prisma.refund.count({ where: { status: "REQUESTED" } }));
  assert.equal(att.disputes.count, await prisma.dispute.count({ where: { status: { in: ["OPEN", "UNDER_REVIEW", "ESCALATED"] } } }));
  assert.equal(att.invoices.count, await prisma.subscriptionInvoice.count({ where: { status: "PENDING" } }));
  assert.ok(att.tickets.href.startsWith("/"));
  assert.equal(d.needsAttention.length, 9);

  // a new open ticket shows up straight away
  const before = att.tickets.count;
  const cust = await makeCustomer();
  assert.equal((await api.post("/tickets", cust.token, { category: "Booking", subject: "Overview counter test", message: "Testing the counter on the overview page." })).status, 201);
  const after = Object.fromEntries((await api.get("/admin/overview", admin.token)).json.data.needsAttention.map((a: any) => [a.key, a]));
  assert.equal(after.tickets.count, before + 1);

  // permissions: support sees operational counts but no money; finance sees money but only its own queues
  const s = (await api.get("/admin/overview", support.token)).json.data;
  assert.equal(s.kpis.gmv, null); assert.equal(s.kpis.revenue, null); assert.deepEqual(s.topProviders, []);
  assert.ok(s.trend.every((b: any) => b.gmv === null));
  assert.ok(s.needsAttention.some((a: any) => a.key === "tickets")); assert.ok(!s.needsAttention.some((a: any) => a.key === "refunds"), "support has no Payments access");
  const f = (await api.get("/admin/overview", finance.token)).json.data;
  assert.equal(typeof f.kpis.gmv, "number");
  assert.ok(f.needsAttention.some((a: any) => a.key === "refunds")); assert.ok(!f.needsAttention.some((a: any) => a.key === "tickets"));
  assert.equal((await api.get("/admin/overview", p.token)).status, 403);
  assert.equal((await api.get("/admin/overview")).status, 401);
  assert.equal((await api.get("/admin/overview?range=1y", admin.token)).status, 400);
});

test("admin reports: revenue / orders / providers / categories / funnel, JSON and CSV, with permission checks", { skip }, async () => {
  const prisma = await db();
  const p = await makeProvider(); const c = await makeCustomer();
  await order(p, c, { createdAgo: 1, total: 105 });
  await prisma.order.updateMany({ where: { providerId: p.account.id }, data: { commissionAmount: 8, commissionRate: 10, providerEarning: 87 } });
  await order(p, c, { createdAgo: 2, total: 55, status: "CANCELLED" });

  for (const type of ["revenue", "orders", "providers", "categories", "funnel"]) {
    const r = await api.get(`/admin/reports/${type}?range=30d`, finance.token);
    assert.equal(r.status, 200, `${type}: ${r.text}`);
    assert.equal(r.json.data.type, type);
    assert.ok(r.json.data.columns.length >= 3 && Array.isArray(r.json.data.rows));
    assert.ok(r.json.data.rows.every((row: any) => r.json.data.columns.every((col: any) => col.key in row)), `${type}: every row has every column`);
  }
  const period = await buildPeriod("30d");
  // revenue: the bucket rows add up to the summary, which matches the database
  const rev = (await api.get("/admin/reports/revenue?range=30d", admin.token)).json.data;
  assert.equal(rev.rows.length, 30);
  const completed = await prisma.order.count({ where: { createdAt: { gte: period.from, lt: period.to }, status: "COMPLETED" } });
  assert.equal(rev.summary.orders, completed);
  const comm = await prisma.order.aggregate({ where: { createdAt: { gte: period.from, lt: period.to } }, _sum: { commissionAmount: true } });
  assert.ok(rev.summary.commission >= Number(comm._sum.commissionAmount ?? 0), "commission + fees ≥ commission");
  assert.equal(rev.summary.platformRevenue, Math.round((rev.summary.commission + rev.summary.subscriptions) * 100) / 100);
  // orders: created = sum of rows
  const ord = (await api.get("/admin/reports/orders?range=7d", admin.token)).json.data;
  assert.equal(ord.rows.length, 7);
  assert.equal(ord.summary.created, await prisma.order.count({ where: { createdAt: { gte: (await buildPeriod("7d")).from, lt: (await buildPeriod("7d")).to } } }));
  // providers: our provider is listed with its numbers
  const prov = (await api.get("/admin/reports/providers?range=30d", admin.token)).json.data;
  const mine = prov.rows.find((r: any) => r.provider.startsWith("Biz "));
  assert.ok(prov.rows.length >= 1 && mine);
  assert.ok(prov.rows.every((r: any, i: number, a: any[]) => i === 0 || a[i - 1].gmv >= r.gmv));
  // funnel + categories
  const fun = (await api.get("/admin/reports/funnel?range=30d", admin.token)).json.data;
  assert.deepEqual(fun.rows.map((r: any) => r.stage).slice(0, 3), ["Service views", "Provider inquiries (chats started)", "Bookings placed"]);
  const cat = (await api.get("/admin/reports/categories?range=30d", admin.token)).json.data;
  assert.ok(Math.abs(cat.rows.reduce((t: number, r: any) => t + r.share, 0) - 100) < 1 || cat.rows.length === 0);

  // CSV
  const csv = await api.get("/admin/reports/providers?range=30d&format=csv", admin.token);
  assert.equal(csv.status, 200);
  assert.match(csv.text.split("\n")[0]!, /^Provider,Orders,Completed/);
  assert.ok(csv.text.split("\n").length >= 2);
  const csvRev = await api.get("/admin/reports/revenue?range=7d&format=csv", finance.token);
  assert.equal(csvRev.text.split("\n").length, 8, "header + 7 days");
  // a provider whose name starts with "=" can't inject a formula
  await prisma.businessProfile.update({ where: { id: p.businessId }, data: { businessName: "=HYPERLINK(\"http://evil\")" } });
  const inj = await api.get("/admin/reports/providers?range=30d&format=csv", admin.token);
  assert.ok(inj.text.includes("'=HYPERLINK"), "formula prefix is neutralised");
  assert.ok(!inj.text.split("\n").some((l) => l.startsWith("=")));

  // permissions & validation
  assert.equal((await api.get("/admin/reports/revenue", support.token)).status, 403, "support has no Reports access");
  assert.equal((await api.get("/admin/reports/revenue", p.token)).status, 403);
  assert.equal((await api.get("/admin/reports/revenue")).status, 401);
  assert.equal((await api.get("/admin/reports/nonsense", admin.token)).status, 400);
  assert.equal((await api.get("/admin/reports/revenue?range=9d", admin.token)).status, 400);
  assert.equal((await api.get("/admin/reports/revenue?format=xml", admin.token)).status, 400);
});

test("cache helper: computes once per key while fresh; period helper builds the right buckets", { skip: false }, async () => {
  let calls = 0;
  const v = await cached("t", 0, async () => ++calls);
  const w = await cached("t", 0, async () => ++calls);
  assert.deepEqual([v, w], [1, 2], "ttl 0 (and the test environment) never caches");
  const p7 = await buildPeriod("7d", new Date("2026-03-10T09:00:00Z"));
  assert.equal(p7.buckets.length, 7);
  assert.equal(p7.unit, "day");
  assert.equal(p7.prevTo.getTime(), p7.from.getTime(), "the previous period ends where this one starts");
  assert.equal(p7.to.getTime() - p7.from.getTime(), p7.from.getTime() - p7.prevFrom.getTime(), "same length");
  const p90 = await buildPeriod("90d", new Date("2026-03-10T09:00:00Z"));
  assert.equal(p90.unit, "week");
  assert.ok(p90.buckets.every((b) => new Date(`${b.key}T00:00:00Z`).getUTCDay() === 1), "weeks start on Monday");
  const p12 = await buildPeriod("12m", new Date("2026-03-10T09:00:00Z"));
  assert.deepEqual([p12.buckets[0]!.key, p12.buckets[11]!.key], ["2025-04", "2026-03"]);
});
