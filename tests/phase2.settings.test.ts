import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;

before(async () => { if (!skip) { server = await startTestServer(); api = apiClient(server.url); } });
after(async () => {
  if (!skip) {
    // leave the shared test DB in its default state
    const { prisma } = await import("../src/config/prisma.js");
    await prisma.platformSetting.deleteMany();
    const { invalidateSettingsCache } = await import("../src/modules/platform/platform.service.js");
    invalidateSettingsCache();
    await server.close(); await disconnectDb();
  }
});

test("settings: defaults are returned and access is RBAC-controlled", { skip }, async () => {
  const customer = await createAccount("CUSTOMER");
  const support = await createAdmin("support"); // Settings: none
  const adminRole = await createAdmin("admin"); // Settings: view only
  const sup = await createAdmin("super_admin");

  assert.equal((await api.get("/admin/settings")).status, 401);
  assert.equal((await api.get("/admin/settings", customer.token)).status, 403);
  assert.equal((await api.get("/admin/settings", support.token)).status, 403);
  assert.equal((await api.get("/admin/settings", adminRole.token)).status, 200);
  assert.equal((await api.patch("/admin/settings/commission", adminRole.token, { defaultRate: 12 })).status, 403, "view-only role cannot edit");

  const all = await api.get("/admin/settings", sup.token);
  assert.deepEqual(Object.keys(all.json.data).sort(), ["booking", "cash", "commission", "crm", "general", "maintenance", "notifications", "payments", "reviews", "security", "support"]);
  assert.equal(all.json.data.commission.defaultRate, 10);
});

test("settings: PATCH merges, returns the new value, other modules see it, and the diff is audited", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const res = await api.patch("/admin/settings/commission", admin.token, { defaultRate: 12 });
  assert.equal(res.status, 200);
  assert.equal(res.json.data.defaultRate, 12);
  assert.equal(res.json.data.payoutSchedule, "weekly", "untouched fields are kept");

  const { getSetting } = await import("../src/modules/platform/platform.service.js");
  assert.equal((await getSetting("commission")).defaultRate, 12, "getSetting sees the change immediately (cache invalidated)");

  const logs = await api.get(`/admin/audit-logs?action=settings.update&entityId=commission&actorId=${admin.account.id}`, admin.token);
  assert.equal(logs.json.data.length, 1);
  const detail = (await api.get(`/admin/audit-logs/${logs.json.data[0].id}`, admin.token)).json.data;
  assert.deepEqual(detail.before, { defaultRate: 10 });
  assert.deepEqual(detail.after, { defaultRate: 12 });
  assert.equal(detail.category, "SETTINGS");

  // no-op patch → no extra audit row
  assert.equal((await api.patch("/admin/settings/commission", admin.token, { defaultRate: 12 })).json.message, "No changes");
  assert.equal((await api.get(`/admin/audit-logs?action=settings.update&actorId=${admin.account.id}`, admin.token)).json.meta.total, 1);
});

test("settings: validation rejects bad values, unknown keys and unknown groups", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  assert.equal((await api.patch("/admin/settings/commission", admin.token, { defaultRate: 99 })).status, 400, "commission is 0–50 %");
  assert.equal((await api.patch("/admin/settings/commission", admin.token, { defaultRate: "ten" })).status, 400);
  assert.equal((await api.patch("/admin/settings/commission", admin.token, { hack: 1 })).status, 400);
  assert.equal((await api.patch("/admin/settings/commission", admin.token, {})).status, 400);
  assert.equal((await api.patch("/admin/settings/general", admin.token, { supportEmail: "nope" })).status, 400);
  assert.equal((await api.patch("/admin/settings/bogus", admin.token, { a: 1 })).status, 404);
  assert.equal((await api.patch("/admin/settings/payments", admin.token, { card: false, bkash: false, nagad: false, cash: false })).status, 400, "at least one method stays on");
  assert.equal((await api.patch("/admin/settings/security", admin.token, { minPasswordLength: 2 })).status, 400);
});

test("settings: maintenance message is sanitized on write; /public/platform exposes only safe fields", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const res = await api.patch("/admin/settings/maintenance", admin.token, { enabled: true, message: '<p onclick="x()">Back soon</p><script>alert(1)</script>' });
  assert.equal(res.status, 200);
  assert.equal(res.json.data.message, "<p>Back soon</p>");

  const pub = await api.get("/public/platform"); // no token
  assert.equal(pub.status, 200);
  assert.equal(pub.json.data.maintenance.enabled, true);
  assert.equal(pub.json.data.maintenance.message, "<p>Back soon</p>");
  assert.ok(pub.json.data.paymentMethods.includes("card"));
  assert.equal(pub.json.data.currency, "USD");
  assert.equal(pub.json.data.security, undefined);
  assert.equal(pub.json.data.commission, undefined);

  await api.patch("/admin/settings/maintenance", admin.token, { enabled: false });
  assert.equal((await api.get("/public/platform")).json.data.maintenance.message, "", "message hidden while maintenance is off");
});

test("maintenance: customer/provider writes get 503, reads/auth/health/admin keep working, switching off restores writes", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const customer = await createAccount("CUSTOMER");
  const provider = await createAccount("PROVIDER");
  const profile = { name: "Maintenance Tester" };

  assert.equal((await api.patch("/me", customer.token, profile)).status, 200, "writes work normally");

  await api.patch("/admin/settings/maintenance", admin.token, { enabled: true, message: "<p>Upgrading the database</p>" });

  const blocked = await api.patch("/me", customer.token, profile);
  assert.equal(blocked.status, 503);
  assert.equal(blocked.json.message, "Upgrading the database", "message is the stripped maintenance text");
  assert.equal((await api.post("/service/create-service", provider.token, {})).status, 503);
  assert.equal((await api.post("/auth/signup", undefined, {})).status, 400, "auth routes are not blocked by maintenance (validation answers instead)");

  assert.equal((await api.get("/me", customer.token)).status, 200, "reads keep working");
  assert.equal((await api.get("/public/platform")).status, 200);
  assert.equal((await api.patch("/me", admin.token, profile)).status, 200, "admin tokens are exempt everywhere");
  assert.equal((await api.patch("/admin/settings/maintenance", admin.token, { enabled: false })).status, 200, "admin can switch it off");

  assert.equal((await api.patch("/me", customer.token, profile)).status, 200, "writes restored");
});
