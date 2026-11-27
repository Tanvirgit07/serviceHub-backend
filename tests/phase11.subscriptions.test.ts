import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";
import { BILLING_MODES, getBilling, setBilling } from "../src/modules/subscriptions/billing.js";
import { runSubscriptionMaintenance } from "../src/modules/subscriptions/subscription.jobs.js";
import { assertWithinPlan, getEffectivePlan, monthlyEquivalent, addPeriod } from "../src/modules/subscriptions/plan.shared.js";
import { resolveCommission } from "../src/modules/payments/commission.service.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;
let admin: Awaited<ReturnType<typeof createAdmin>>;
let finance: Awaited<ReturnType<typeof createAdmin>>;
let support: Awaited<ReturnType<typeof createAdmin>>;
let plans: { free: any; pro: any; business: any };
const uniq = () => Math.random().toString(36).slice(2, 8);
const db = async () => (await import("../src/config/prisma.js")).prisma;
const DAY = 86_400_000;
const realBilling = getBilling();
const leftPending: string[] = [];
const FREE_LIMITS = { maxServices: 3, maxStaff: 1 };
const PLAN_DEFAULTS = {
  free: { monthlyPrice: 0, yearlyPrice: 0, commissionDiscount: 0, maxServices: 3, maxStaff: 1, trialDays: 0, isActive: true },
  pro: { monthlyPrice: 19, yearlyPrice: 190, commissionDiscount: 2, maxServices: 15, maxStaff: 5, trialDays: 14, isActive: true },
  business: { monthlyPrice: 49, yearlyPrice: 490, commissionDiscount: 4, maxServices: 100, maxStaff: 25, trialDays: 14, isActive: true },
};
const resetPlans = async () => {
  for (const k of ["free", "pro", "business"] as const) assert.equal((await api.patch(`/admin/plans/${plans[k].id}`, admin.token, PLAN_DEFAULTS[k])).status, 200, k);
};
const loadPlans = async () => {
  const list = (await api.get("/admin/plans", admin.token)).json.data as any[];
  plans = { free: list.find((p) => p.key === "free"), pro: list.find((p) => p.key === "pro"), business: list.find((p) => p.key === "business") };
};

before(async () => {
  if (skip) return;
  server = await startTestServer();
  api = apiClient(server.url);
  admin = await createAdmin("super_admin");
  finance = await createAdmin("finance");
  support = await createAdmin("support");
  await loadPlans();
  await resetPlans();
  setBilling(BILLING_MODES.sandbox);
});
after(async () => {
  if (skip) return;
  setBilling(realBilling);
  await resetPlans();
  await (await db()).businessProfile.updateMany({ where: { id: { in: leftPending } }, data: { status: "REJECTED" } });
  await server.close();
  await disconnectDb();
});

const makeProvider = async () => {
  const provider = await createAccount("PROVIDER", { name: `Prov ${uniq()}` });
  const biz = await api.put("/provider/business", provider.token, { businessName: `Biz ${uniq()}`, phone: "+880 1711-000000", address: "Road 5, Dhanmondi", city: "Dhaka" });
  assert.equal(biz.status, 200, biz.text);
  leftPending.push(biz.json.data.id);
  return { ...provider, businessId: biz.json.data.id as string };
};
type Prov = Awaited<ReturnType<typeof makeProvider>>;
const mine = async (p: Prov) => { const r = await api.get("/provider/subscription", p.token); assert.equal(r.status, 200, r.text); return r.json.data; };
const subscribe = (p: Prov, planId: string, interval = "MONTHLY") => api.post("/provider/subscription", p.token, { planId, interval });
const inbox = async (token: string) => (await api.get("/me/notifications?limit=50", token)).json.data as { title: string; event: string }[];
const addServices = async (p: Prov, n: number) => {
  const prisma = await db();
  for (let i = 0; i < n; i++) await prisma.service.create({ data: { providerId: p.account.id, title: `S${i} ${uniq()}`, description: "<p>desc desc desc</p>", price: 10 } });
};
const addStaff = async (p: Prov, n: number) => {
  const prisma = await db();
  for (let i = 0; i < n; i++) await prisma.staffMember.create({ data: { businessId: p.businessId, name: `Staff ${i}`, role: "TECHNICIAN" } });
};
const category = async () => (await api.post("/admin/categories", admin.token, { name: `Cat ${uniq()}`, subCategories: [] })).json.data.id as string;
const newService = async (p: Prov, categoryId: string) => api.post("/provider/services", p.token, { title: `New ${uniq()}`, description: "<p>A long enough description for a service.</p>", price: 50, categoryId });
const NOW = () => new Date();

/* ------------------------------------------------------------------------------------------------ plans */
test("plans: public list shows active plans only; admin CRUD, permissions and the default-plan rules", { skip }, async () => {
  const pub = await api.get("/plans");
  assert.equal(pub.status, 200, pub.text);
  assert.deepEqual(pub.json.data.map((p: any) => p.key).slice(0, 3), ["free", "pro", "business"]);
  assert.ok(!("subscribers" in pub.json.data[0]), "the public list has no internal counters");

  // permissions: finance runs plans, support only reads
  const body = { name: `Test ${uniq()}`, monthlyPrice: 9, yearlyPrice: 90, commissionDiscount: 1, maxServices: 7, maxStaff: 2, features: ["One", " Two "], trialDays: 7, isActive: true, isPopular: false, description: "<p>Hi <script>x</script></p>" };
  assert.equal((await api.get("/admin/plans", finance.token)).status, 200);
  assert.equal((await api.get("/admin/plans", support.token)).status, 403, "support has no Payments access");
  assert.equal((await api.post("/admin/plans", support.token, body)).status, 403);
  assert.equal((await api.post("/admin/plans", (await createAccount("PROVIDER")).token, body)).status, 403);
  assert.equal((await api.post("/admin/plans", finance.token, { ...body, monthlyPrice: -1 })).status, 400);
  assert.equal((await api.post("/admin/plans", finance.token, { ...body, maxServices: 0 })).status, 400);
  assert.equal((await api.post("/admin/plans", finance.token, { ...body, surprise: 1 })).status, 400);
  const created = await api.post("/admin/plans", finance.token, body);
  assert.equal(created.status, 201, created.text);
  const p = created.json.data;
  assert.deepEqual(p.features, ["One", "Two"]);
  assert.ok(!p.description.includes("script"));
  assert.equal(p.isDefault, false);
  assert.equal((await api.post("/admin/plans", finance.token, body)).status, 409, "duplicate name");

  // edit, deactivate → disappears from the public list, still in the admin list
  assert.equal((await api.patch(`/admin/plans/${p.id}`, finance.token, { monthlyPrice: 12 })).json.data.monthlyPrice, 12);
  assert.equal((await api.patch(`/admin/plans/${p.id}`, finance.token, {})).status, 400);
  assert.equal((await api.patch(`/admin/plans/${p.id}`, finance.token, { isActive: false })).status, 200);
  assert.ok(!(await api.get("/plans")).json.data.some((x: any) => x.id === p.id));
  assert.ok((await api.get("/admin/plans", finance.token)).json.data.some((x: any) => x.id === p.id));
  assert.equal((await api.patch(`/admin/plans/${p.id}`, finance.token, { isActive: false, monthlyPrice: 5 })).status, 200);

  // the default plan: always one, always free, never switched off
  assert.equal((await api.patch(`/admin/plans/${plans.free.id}`, finance.token, { isActive: false })).status, 409);
  assert.equal((await api.patch(`/admin/plans/${plans.free.id}`, finance.token, { isDefault: false })).status, 409);
  assert.equal((await api.patch(`/admin/plans/${plans.free.id}`, finance.token, { monthlyPrice: 5 })).status, 400);
  assert.equal((await api.patch(`/admin/plans/${plans.pro.id}`, finance.token, { isDefault: true })).status, 400, "a paid plan cannot become the default");
  assert.equal((await api.patch(`/admin/plans/${plans.free.id}`, finance.token, { name: "Pro" })).status, 409, "names are unique");
  assert.equal((await api.patch(`/admin/plans/00000000-0000-0000-0000-000000000000`, finance.token, { maxStaff: 2 })).status, 404);
});

/* ------------------------------------------------------------------------------------------------ the lifecycle */
test("subscriptions: free by default → trial → paid → upgrade with credit → scheduled downgrade → cancel → free again", { skip }, async () => {
  const p = await makeProvider();
  let m = await mine(p);
  assert.equal(m.isFree, true);
  assert.equal(m.plan.key, "free");
  assert.equal(m.subscription, null);
  assert.deepEqual(m.usage, { services: { used: 0, max: 3 }, staff: { used: 0, max: 1 } });
  assert.equal(m.trialAvailable, true);

  // validation / access
  assert.equal((await api.get("/provider/subscription")).status, 401);
  assert.equal((await api.get("/provider/subscription", (await createAccount("CUSTOMER")).token)).status, 403);
  assert.equal((await api.post("/provider/subscription", p.token, { planId: "nope", interval: "MONTHLY" })).status, 400);
  assert.equal((await api.post("/provider/subscription", p.token, { planId: plans.pro.id, interval: "WEEKLY" })).status, 400);
  assert.equal((await api.post("/provider/subscription", p.token, { planId: "00000000-0000-0000-0000-000000000000", interval: "MONTHLY" })).status, 404);
  assert.equal((await api.post("/provider/subscription/cancel", p.token, {})).status, 409, "nothing to cancel on the free plan");

  // Pro starts as a 14-day trial: no charge, no invoice
  const t = await subscribe(p, plans.pro.id);
  assert.equal(t.status, 201, t.text);
  m = t.json.data;
  assert.equal(m.subscription.status, "TRIALING");
  assert.equal(m.isFree, false);
  assert.equal(m.plan.key, "pro");
  assert.equal(m.invoices.length, 0);
  assert.equal(m.trialAvailable, false);
  assert.ok(Math.abs((new Date(m.subscription.trialEndsAt).getTime() - Date.now()) / DAY - 14) < 0.1);
  assert.equal((await getEffectivePlan(p.account.id)).key, "pro");
  assert.ok((await inbox(p.token)).some((n) => n.event === "subscription.trial_started"));
  assert.equal((await subscribe(p, plans.pro.id)).status, 201, "paying during the trial is allowed (it converts the trial)");
  m = await mine(p);
  assert.equal(m.subscription.status, "ACTIVE");
  assert.equal(m.invoices.length, 1);
  assert.equal(m.invoices[0].amount, 19);
  assert.equal(m.invoices[0].status, "PAID");
  assert.match(m.invoices[0].number, /^INV-\d+$/);
  assert.equal((await subscribe(p, plans.pro.id)).status, 409, "same plan, same interval");

  // upgrade to Business: immediate, charged the price minus a credit for the unused time of the Pro month
  const up = await subscribe(p, plans.business.id);
  assert.equal(up.status, 201, up.text);
  m = up.json.data;
  assert.equal(m.plan.key, "business");
  const inv = m.invoices[0];
  assert.equal(inv.planName, "Business");
  assert.ok(inv.credit > 18 && inv.credit <= 19, `credit ${inv.credit}`);
  assert.ok(Math.abs(inv.amount - (49 - inv.credit)) < 0.011);
  assert.ok((await inbox(p.token)).some((n) => n.event === "subscription.upgraded"));

  // downgrade back to Pro is scheduled for the renewal, not applied now (while the usage fits)
  const down = await subscribe(p, plans.pro.id);
  assert.equal(down.status, 201, down.text);
  m = down.json.data;
  assert.equal(m.plan.key, "business", "still Business until the period ends");
  assert.equal(m.subscription.pendingPlan.name, "Pro");
  // …and it is refused while the current usage doesn't fit
  await addStaff(p, 8);
  const blocked = await subscribe(p, plans.pro.id); // 8 team members > the 5 that Pro allows
  assert.equal(blocked.status, 409, blocked.text);
  assert.match(blocked.json.message, /8 team members/);
});

test("subscriptions: a downgrade that does not fit is refused, and a cancelled plan falls back to Free at the period end", { skip }, async () => {
  const p = await makeProvider();
  assert.equal((await subscribe(p, plans.business.id)).status, 201); // trial → Business
  await addServices(p, 5);
  // Business → Pro fits (5 ≤ 15) but staff 2…ok; add staff beyond Pro's 5
  const prisma = await db();
  for (let i = 0; i < 6; i++) await prisma.staffMember.create({ data: { businessId: p.businessId, name: `S${i}`, role: "TECHNICIAN" } });
  const refused = await subscribe(p, plans.pro.id);
  assert.equal(refused.status, 409, refused.text);
  assert.match(refused.json.message, /6 team members/);
  assert.equal((await mine(p)).subscription.pendingPlan, null);

  // cancel at the end of the trial/period: still Business until then
  const c = await api.post("/provider/subscription/cancel", p.token, { reason: "Too expensive <b>for me</b>" });
  assert.equal(c.status, 200, c.text);
  // trial cancellation is immediate and free
  assert.equal(c.json.data.isFree, true);
  assert.equal(c.json.data.plan.key, "free");
  assert.equal(c.json.data.invoices.length, 0, "never charged");
  assert.ok((await inbox(p.token)).some((n) => n.event === "subscription.cancelled"));

  // grandfathering: the 5 services and 6 staff stay, but nothing new can be added on Free
  assert.equal((await prisma.service.count({ where: { providerId: p.account.id } })), 5);
  await assert.rejects(() => assertWithinPlan(p.account.id, "services"), /Free plan allows up to 3 services/);
  await assert.rejects(() => assertWithinPlan(p.account.id, "staff"), /Upgrade your plan/);
});

test("subscriptions: paid plan — cancel/resume, renewal, scheduled downgrade at renewal, expiry back to Free", { skip }, async () => {
  const p = await makeProvider();
  const prisma = await db();
  // use up the trial first so the next subscription is charged at once
  assert.equal((await subscribe(p, plans.pro.id)).status, 201);
  assert.equal((await api.post("/provider/subscription/cancel", p.token, {})).status, 200);
  const paid = await subscribe(p, plans.business.id, "YEARLY");
  assert.equal(paid.status, 201, paid.text);
  let m = paid.json.data;
  assert.equal(m.subscription.status, "ACTIVE");
  assert.equal(m.subscription.interval, "YEARLY");
  assert.equal(m.invoices[0].amount, 490);
  const end = new Date(m.subscription.currentPeriodEnd);
  assert.ok(Math.abs((end.getTime() - Date.now()) / DAY - 365) < 2);

  // cancel → keeps the plan until the end; resume undoes it; double actions are 409
  m = (await api.post("/provider/subscription/cancel", p.token, {})).json.data;
  assert.equal(m.subscription.cancelAtPeriodEnd, true);
  assert.equal(m.plan.key, "business");
  assert.equal((await api.post("/provider/subscription/cancel", p.token, {})).status, 409);
  assert.equal((await api.post("/provider/subscription/resume", p.token, {})).json.data.subscription.cancelAtPeriodEnd, false);
  assert.equal((await api.post("/provider/subscription/resume", p.token, {})).status, 409);

  // schedule a downgrade to Pro (yearly) and let the period run out: the maintenance job renews as Pro
  assert.equal((await subscribe(p, plans.pro.id, "YEARLY")).status, 201);
  const dayAfter = new Date(end.getTime() + DAY);
  const before = await prisma.subscriptionInvoice.count({ where: { providerId: p.account.id } });
  const r = await runSubscriptionMaintenance(dayAfter);
  assert.ok(r.renewed >= 1);
  m = await mine(p);
  assert.equal(m.plan.key, "pro");
  assert.equal(m.subscription.pendingPlan, null);
  assert.equal(m.invoices.length, before - 0 + 1 > 5 ? 5 : before + 1);
  assert.equal(m.invoices[0].amount, 190);
  assert.ok(new Date(m.subscription.currentPeriodEnd).getTime() > end.getTime(), "the new period starts where the old one ended");
  assert.ok((await inbox(p.token)).some((n) => n.event === "subscription.renewed"));
  const invoicesNow = await prisma.subscriptionInvoice.count({ where: { providerId: p.account.id } });
  await runSubscriptionMaintenance(dayAfter);
  assert.equal(await prisma.subscriptionInvoice.count({ where: { providerId: p.account.id } }), invoicesNow, "running it twice renews once");

  // cancel + period end → CANCELLED → Free
  assert.equal((await api.post("/provider/subscription/cancel", p.token, {})).status, 200);
  const later = new Date(new Date(m.subscription.currentPeriodEnd).getTime() + DAY);
  assert.ok((await runSubscriptionMaintenance(later)).cancelled >= 1);
  m = await mine(p);
  assert.equal(m.isFree, true);
  assert.equal(m.plan.key, "free");
  assert.ok((await inbox(p.token)).some((n) => n.event === "subscription.ended"));
  // a returning provider has used the trial: Pro is charged at once now
  const again = await subscribe(p, plans.pro.id);
  assert.equal(again.status, 201, again.text);
  assert.equal(again.json.data.subscription.status, "ACTIVE");
  assert.equal(again.json.data.trialAvailable, false);
});

test("subscriptions: trial reminder, then the trial converts (charged) or expires", { skip }, async () => {
  const prisma = await db();
  const a = await makeProvider();
  assert.equal((await subscribe(a, plans.pro.id)).status, 201);
  // 12 days in: the "ends soon" reminder goes out once
  const near = new Date(Date.now() + 12 * DAY);
  assert.ok((await runSubscriptionMaintenance(near)).reminders >= 1);
  assert.ok((await inbox(a.token)).some((n) => n.event === "subscription.trial_ending"));
  assert.equal((await prisma.subscription.findUniqueOrThrow({ where: { providerId: a.account.id } })).trialReminderSentAt !== null, true);
  await runSubscriptionMaintenance(near);
  assert.equal((await inbox(a.token)).filter((n) => n.event === "subscription.trial_ending").length, 1, "only one reminder");
  // after 14 days: charged, ACTIVE
  const done = new Date(Date.now() + 15 * DAY);
  assert.ok((await runSubscriptionMaintenance(done)).trialsConverted >= 1);
  const m = await mine(a);
  assert.equal(m.subscription.status, "ACTIVE");
  assert.equal(m.invoices[0].amount, 19);
  assert.equal(m.invoices[0].status, "PAID");

  // manual billing: the trial ends with an unpaid invoice → EXPIRED until an admin confirms the payment
  setBilling(BILLING_MODES.manual);
  try {
    const b = await makeProvider();
    assert.equal((await subscribe(b, plans.pro.id)).status, 201);
    await runSubscriptionMaintenance(new Date(Date.now() + 15 * DAY));
    const mb = await mine(b);
    assert.equal(mb.isFree, true, "no access without payment");
    assert.equal(mb.pendingInvoice.status, "PENDING");
    assert.equal(mb.pendingInvoice.amount, 19);
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { providerId: b.account.id } });
    assert.equal(sub.status, "EXPIRED");
  } finally { setBilling(BILLING_MODES.sandbox); }
});

/* ------------------------------------------------------------------------------------------------ limits */
test("limits: Free allows 3 services and 1 team member; a paid plan lifts them; API answers 403 with the plan name", { skip }, async () => {
  const p = await makeProvider();
  const cat = await category();
  for (let i = 0; i < 3; i++) assert.equal((await newService(p, cat)).status, 201);
  const over = await newService(p, cat);
  assert.equal(over.status, 403, over.text);
  assert.match(over.json.message, /Free plan allows up to 3 services/);

  assert.equal((await api.post("/provider/staff", p.token, { name: "First", role: "MANAGER" })).status, 201);
  const staffOver = await api.post("/provider/staff", p.token, { name: "Second", role: "MANAGER" });
  assert.equal(staffOver.status, 403, staffOver.text);
  assert.match(staffOver.json.message, /1 team members/);

  assert.equal((await subscribe(p, plans.pro.id)).status, 201); // trial counts: it is a live Pro subscription
  assert.equal((await newService(p, cat)).status, 201);
  assert.equal((await api.post("/provider/staff", p.token, { name: "Second", role: "MANAGER" })).status, 201);

  // a plan limit edited by an admin applies to everyone on it immediately
  assert.equal((await api.patch(`/admin/plans/${plans.pro.id}`, finance.token, { maxServices: 4 })).status, 200);
  try { assert.equal((await newService(p, cat)).status, 403, "4 services already exist on a 4-service plan"); }
  finally { await resetPlans(); }
  assert.equal((await newService(p, cat)).status, 201);
});

test("commission: a paid plan takes points off the platform rate, but never stacks on a provider's negotiated rule", { skip }, async () => {
  const prisma = await db();
  const base = (await resolveCommission(null, null)).rate;
  const free = await makeProvider();
  assert.equal((await resolveCommission(null, free.account.id)).rate, base);
  assert.equal((await resolveCommission(null, free.account.id)).planDiscount, undefined);

  const pro = await makeProvider();
  assert.equal((await subscribe(pro, plans.pro.id)).status, 201);
  const r = await resolveCommission(null, pro.account.id);
  assert.equal(r.rate, Math.max(0, base - 2));
  assert.equal(r.planDiscount, 2);

  const biz = await makeProvider();
  assert.equal((await subscribe(biz, plans.business.id)).status, 201);
  assert.equal((await resolveCommission(null, biz.account.id)).rate, Math.max(0, base - 4));

  // a rule written for this provider is a deal of its own: no plan discount on top
  await prisma.commissionRule.create({ data: { providerId: biz.account.id, rate: 7, reason: "Negotiated", active: true } });
  const deal = await resolveCommission(null, biz.account.id);
  assert.equal(deal.rate, 7);
  assert.equal(deal.source, "provider_rule");
  assert.equal(deal.planDiscount, undefined);
});

/* ------------------------------------------------------------------------------------------------ manual billing + admin */
test("manual billing: pending invoice → admin confirms → active; void; stale invoice; permissions; grace expiry", { skip }, async () => {
  const prisma = await db();
  setBilling(BILLING_MODES.manual);
  try {
    const p = await makeProvider();
    // use the trial first (no money), end it → pending invoice; instead go straight: a provider who used the trial
    assert.equal((await subscribe(p, plans.pro.id)).status, 201);
    assert.equal((await api.post("/provider/subscription/cancel", p.token, {})).status, 200);
    const r = await subscribe(p, plans.business.id);
    assert.equal(r.status, 201, r.text);
    let m = r.json.data;
    assert.equal(m.isFree, true, "not active until paid");
    assert.equal(m.pendingInvoice.amount, 49);
    assert.equal(m.billingMode, "manual");
    const invId = m.pendingInvoice.id as string;
    assert.ok((await inbox(p.token)).some((n) => n.event === "subscription.invoice_pending"));
    assert.ok((await inbox(finance.token)).some((n) => n.event === "subscription.invoice_pending"), "the finance team is told");
    assert.equal((await subscribe(p, plans.pro.id)).status, 409, "one open invoice at a time");

    // admin side: list + permissions
    const list = await api.get("/admin/subscription-invoices?status=PENDING", finance.token);
    assert.equal(list.status, 200, list.text);
    const row = list.json.data.find((x: any) => x.id === invId);
    assert.equal(row.provider.id, p.account.id);
    assert.ok(list.json.meta.pending >= 1);
    assert.equal((await api.post(`/admin/subscription-invoices/${invId}/mark-paid`, support.token, { reference: "BKASH-1" })).status, 403);
    assert.equal((await api.post(`/admin/subscription-invoices/${invId}/mark-paid`, p.token, { reference: "BKASH-1" })).status, 403);
    assert.equal((await api.post(`/admin/subscription-invoices/${invId}/mark-paid`, finance.token, { reference: "x" })).status, 400);
    const paid = await api.post(`/admin/subscription-invoices/${invId}/mark-paid`, finance.token, { reference: "BKASH-9F3K2" });
    assert.equal(paid.status, 200, paid.text);
    assert.equal(paid.json.data.status, "PAID");
    assert.equal(paid.json.data.reference, "BKASH-9F3K2");
    assert.equal((await api.post(`/admin/subscription-invoices/${invId}/mark-paid`, finance.token, { reference: "BKASH-AGAIN" })).status, 409, "paid once");
    m = await mine(p);
    assert.equal(m.isFree, false);
    assert.equal(m.plan.key, "business");
    assert.equal(m.pendingInvoice, null);
    assert.ok((await inbox(p.token)).some((n) => n.event === "subscription.paid"));
    assert.equal((await api.get("/admin/audit-logs?search=subscription.invoice_paid", admin.token)).status, 200);

    // void: a provider can cancel their own unpaid invoice, never someone else's
    const q = await makeProvider();
    assert.equal((await subscribe(q, plans.pro.id)).status, 201);
    assert.equal((await api.post("/provider/subscription/cancel", q.token, {})).status, 200);
    const qi = (await subscribe(q, plans.pro.id)).json.data.pendingInvoice.id as string;
    assert.equal((await api.del(`/provider/subscription/invoices/${qi}`, p.token)).status, 404, "not their invoice");
    assert.equal((await api.del(`/provider/subscription/invoices/${qi}`, q.token)).status, 200);
    assert.equal((await mine(q)).pendingInvoice, null);
    assert.equal((await api.del(`/provider/subscription/invoices/${qi}`, q.token)).status, 409, "already void");
    assert.equal((await api.post(`/admin/subscription-invoices/${qi}/void`, finance.token, { reason: "again" })).status, 409);

    // admin void with a reason
    const w = await makeProvider();
    assert.equal((await subscribe(w, plans.pro.id)).status, 201);
    assert.equal((await api.post("/provider/subscription/cancel", w.token, {})).status, 200);
    const wi = (await subscribe(w, plans.pro.id)).json.data.pendingInvoice.id as string;
    assert.equal((await api.post(`/admin/subscription-invoices/${wi}/void`, finance.token, { reason: "" })).status, 400);
    assert.equal((await api.post(`/admin/subscription-invoices/${wi}/void`, finance.token, { reason: "Duplicate request" })).json.data.status, "VOID");

    // renewal that is never paid: still active during the grace period, expired after it
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { providerId: p.account.id } });
    const afterEnd = new Date(sub.currentPeriodEnd.getTime() + DAY);
    assert.equal((await runSubscriptionMaintenance(afterEnd)).pendingInvoices >= 1, true);
    assert.equal((await mine(p)).isFree, false, "inside the 3-day grace period");
    const renewalInv = await prisma.subscriptionInvoice.findFirstOrThrow({ where: { providerId: p.account.id, status: "PENDING" } });
    assert.equal(renewalInv.periodStart.getTime(), sub.currentPeriodEnd.getTime());
    await runSubscriptionMaintenance(afterEnd);
  assert.equal(await prisma.subscriptionInvoice.count({ where: { providerId: p.account.id, status: "PENDING" } }), 1, "no second renewal invoice");
    const expiredRun = await runSubscriptionMaintenance(new Date(sub.currentPeriodEnd.getTime() + 5 * DAY));
    assert.ok(expiredRun.expired >= 1);
    assert.equal((await mine(p)).isFree, true);
    assert.ok((await inbox(p.token)).some((n) => n.event === "subscription.expired"));
    // paying the stale invoice later restarts a fresh period from today
    const late = await api.post(`/admin/subscription-invoices/${renewalInv.id}/mark-paid`, finance.token, { reference: "LATE-001" });
    assert.equal(late.status, 200, late.text);
    assert.ok(new Date(late.json.data.periodEnd).getTime() > Date.now());
    assert.equal((await mine(p)).isFree, false);
  } finally { setBilling(BILLING_MODES.sandbox); }
});

test("admin: subscriptions list + MRR/churn/trend, plan change / cancel / reactivate need a reason and are audited", { skip }, async () => {
  const a = await makeProvider();
  const b = await makeProvider();
  assert.equal((await subscribe(a, plans.pro.id)).status, 201);
  assert.equal((await subscribe(a, plans.pro.id)).status, 201);
  assert.equal((await subscribe(b, plans.business.id)).status, 201); // trial → TRIALING
  const list = await api.get(`/admin/subscriptions?search=${encodeURIComponent((await mine(a)).subscription.number)}`, finance.token);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.data.length, 1);
  const s = list.json.data[0];
  assert.equal(s.plan.name, "Pro");
  assert.equal(s.status, "ACTIVE");
  assert.equal(s.mrr, 19);
  assert.equal(s.provider.id, a.account.id);
  const stats = list.json.meta.stats;
  assert.ok(stats.mrr >= 19 && stats.active >= 1 && stats.trialing >= 1);
  assert.equal(list.json.meta.trend.length, 6);
  assert.ok(list.json.meta.trend[5].revenue >= 19, "this month's invoices are in the trend");
  assert.equal((await api.get("/admin/subscriptions?status=NOPE", finance.token)).status, 400);
  assert.equal((await api.get("/admin/subscriptions", a.token)).status, 403);
  assert.ok((await api.get(`/admin/subscriptions?status=TRIALING&planId=${plans.business.id}`, finance.token)).json.data.some((x: any) => x.provider.id === b.account.id));
  assert.equal(monthlyEquivalent({ monthlyPrice: 19 as never, yearlyPrice: 190 as never }, "YEARLY").toFixed(2), "15.83");
  assert.equal(addPeriod(new Date("2026-01-31T00:00:00Z"), "YEARLY").getUTCFullYear(), 2027);

  // change plan: a reason is mandatory; keeps the period; tells the provider
  assert.equal((await api.patch(`/admin/subscriptions/${s.number}`, finance.token, { planId: plans.business.id, reason: "" })).status, 400);
  assert.equal((await api.patch(`/admin/subscriptions/${s.number}`, finance.token, { planId: plans.free.id, reason: "to free" })).status, 400);
  const ch = await api.patch(`/admin/subscriptions/${s.number}`, finance.token, { planId: plans.business.id, reason: "Goodwill upgrade after an outage" });
  assert.equal(ch.status, 200, ch.text);
  assert.equal(ch.json.data.plan.name, "Business");
  assert.equal(new Date(ch.json.data.currentPeriodEnd).getTime(), new Date(s.currentPeriodEnd).getTime(), "an active period is kept");
  assert.ok((await inbox(a.token)).some((n) => n.event === "subscription.changed"));

  // cancel (at period end, then immediately), reactivate (comp)
  assert.equal((await api.post(`/admin/subscriptions/${s.number}/cancel`, finance.token, { reason: "" })).status, 400);
  assert.equal((await api.post(`/admin/subscriptions/${s.number}/cancel`, finance.token, { reason: "Chargeback" })).json.data.cancelAtPeriodEnd, true);
  const gone = await api.post(`/admin/subscriptions/${s.number}/cancel`, finance.token, { reason: "Fraud", immediately: true });
  assert.equal(gone.json.data.status, "CANCELLED");
  assert.equal((await mine(a)).isFree, true);
  assert.equal((await api.post(`/admin/subscriptions/${s.number}/cancel`, finance.token, { reason: "again" })).status, 409);
  assert.equal((await api.post(`/admin/subscriptions/${s.number}/reactivate`, support.token, { reason: "Mistake" })).status, 403);
  const back = await api.post(`/admin/subscriptions/${s.number}/reactivate`, finance.token, { reason: "Cancelled by mistake" });
  assert.equal(back.status, 200, back.text);
  assert.equal(back.json.data.status, "ACTIVE");
  assert.equal((await mine(a)).isFree, false);
  assert.equal((await api.post(`/admin/subscriptions/${s.number}/reactivate`, finance.token, { reason: "twice" })).status, 409);
  assert.equal((await api.patch(`/admin/subscriptions/SUB-99999999`, finance.token, { planId: plans.pro.id, reason: "nope" })).status, 404);
  const audit = await api.get("/admin/audit-logs?search=subscription.", admin.token);
  assert.equal(audit.status, 200);
});

test("env: SUBSCRIPTION_BILLING defaults and is refused in an unsafe combination", { skip: false }, async () => {
  const { parseEnv } = await import("../src/config/env.js");
  const base = { DATABASE_URL: "postgresql://u:p@localhost:5432/db", JWT_ACCESS_SECRET: "a", JWT_REFRESH_SECRET: "b" } as NodeJS.ProcessEnv;
  const prod = { ...base, NODE_ENV: "production", PAYMENT_WEBHOOK_SECRET: "x".repeat(40), PAYOUT_ENCRYPTION_KEY: "a".repeat(64), CORS_ORIGINS: "https://a.example" } as NodeJS.ProcessEnv;
  assert.equal(parseEnv(base).subscriptions.billing, "sandbox");
  assert.equal(parseEnv(prod).subscriptions.billing, "manual", "production defaults to manual billing");
  assert.throws(() => parseEnv({ ...prod, SUBSCRIPTION_BILLING: "sandbox" }), /not allowed in production/);
  assert.throws(() => parseEnv({ ...base, SUBSCRIPTION_BILLING: "stripe" }), /must be "sandbox" or "manual"/);
  assert.equal(parseEnv({ ...base, SUBSCRIPTION_GRACE_DAYS: "5" }).subscriptions.renewalGraceDays, 5);
  void NOW; void FREE_LIMITS;
});
