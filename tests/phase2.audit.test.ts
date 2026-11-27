import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb, TEST_PASSWORD } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;

before(async () => { if (!skip) { server = await startTestServer(); api = apiClient(server.url); } });
after(async () => { if (!skip) { await server.close(); await disconnectDb(); } });

test("audit: an admin mutation writes an AuditLog row with before/after, actor and ip", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const target = await createAccount("CUSTOMER", { name: "Audit Target" });

  assert.equal((await api.patch(`/admin/customers/${target.account.id}/status`, admin.token, { status: "SUSPENDED", reason: "chargebacks" })).status, 200);

  const res = await api.get(`/admin/audit-logs?entityId=${target.account.id}`, admin.token);
  assert.equal(res.status, 200);
  assert.equal(res.json.data.length, 1);
  const row = res.json.data[0];
  assert.equal(row.action, "customer.suspended");
  assert.equal(row.summary, "Suspended customer");
  assert.equal(row.category, "USER");
  assert.equal(row.actorId, admin.account.id);
  assert.equal(row.entityLabel, "Audit Target");

  const detail = await api.get(`/admin/audit-logs/${row.id}`, admin.token);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.json.data.before, { status: "ACTIVE" });
  assert.deepEqual(detail.json.data.after, { status: "SUSPENDED" });
  assert.equal(detail.json.data.metadata.reason, "chargebacks");
});

test("audit: access control — 401 anonymous, 403 customer and roles without Reports:view", { skip }, async () => {
  const customer = await createAccount("CUSTOMER");
  const support = await createAdmin("support"); // no Reports permission
  const finance = await createAdmin("finance"); // Reports: view
  assert.equal((await api.get("/admin/audit-logs")).status, 401);
  assert.equal((await api.get("/admin/audit-logs", customer.token)).status, 403);
  assert.equal((await api.get("/admin/audit-logs", support.token)).status, 403);
  assert.equal((await api.get("/admin/audit-logs", finance.token)).status, 200);
});

test("audit: the trail is read-only through the API", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const id = "00000000-0000-4000-8000-000000000000";
  assert.equal((await api.del(`/admin/audit-logs/${id}`, admin.token)).status, 404);
  assert.equal((await api.patch(`/admin/audit-logs/${id}`, admin.token, {})).status, 404);
  assert.equal((await api.get(`/admin/audit-logs/${id}`, admin.token)).status, 404);
});

test("audit: filters, search, pagination, validation and CSV export", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const tag = Math.random().toString(36).slice(2, 8);
  const a = await createAccount("CUSTOMER", { name: `Filterable ${tag}` });
  await api.patch(`/admin/customers/${a.account.id}/status`, admin.token, { status: "SUSPENDED" });
  await api.patch(`/admin/customers/${a.account.id}/status`, admin.token, { status: "ACTIVE" });

  const byAction = await api.get(`/admin/audit-logs?entityId=${a.account.id}&action=customer.active`, admin.token);
  assert.equal(byAction.json.meta.total, 1);
  const search = await api.get(`/admin/audit-logs?search=Filterable%20${tag}&limit=1&page=2`, admin.token);
  assert.equal(search.json.meta.total, 2);
  assert.equal(search.json.data.length, 1);
  const future = await api.get(`/admin/audit-logs?entityId=${a.account.id}&from=2999-01-01`, admin.token);
  assert.equal(future.json.meta.total, 0);

  assert.equal((await api.get("/admin/audit-logs?category=BOGUS", admin.token)).status, 400);
  assert.equal((await api.get("/admin/audit-logs?sortBy=metadata", admin.token)).status, 400);
  assert.equal((await api.get("/admin/audit-logs?from=notadate", admin.token)).status, 400);

  const csv = await api.get(`/admin/audit-logs/export?entityId=${a.account.id}`, admin.token);
  assert.equal(csv.status, 200);
  const text = csv.text;
  assert.equal(text.split("\n").length, 3, "header + 2 rows");
});

test("audit: admin sign-in success and failure are recorded; passwords are never stored", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const ok = await api.post("/auth/admin/signin", undefined, { email: admin.account.email, password: TEST_PASSWORD });
  assert.equal(ok.status, 200);
  const bad = await api.post("/auth/admin/signin", undefined, { email: admin.account.email, password: "WrongPass1!" });
  assert.equal(bad.status, 401);

  const logs = await api.get(`/admin/audit-logs?category=AUTH&search=${encodeURIComponent(admin.account.email)}`, admin.token);
  const actions = logs.json.data.map((l: { action: string }) => l.action);
  assert.ok(actions.includes("auth.signin_failed"));
  const okLog = (await api.get(`/admin/audit-logs?actorId=${admin.account.id}&action=auth.signin`, admin.token)).json.data;
  assert.equal(okLog.length, 1);
  const failedId = logs.json.data.find((l: { action: string }) => l.action === "auth.signin_failed").id;
  const failed = await api.get(`/admin/audit-logs/${failedId}`, admin.token);
  assert.ok(!JSON.stringify(failed.json.data).includes("WrongPass1!"));
});

test("audit: redact() strips secrets", async () => {
  const { redact } = await import("../src/utils/audit.js");
  assert.deepEqual(redact({ name: "a", password: "x", nested: { refreshToken: "y", ok: 1 } }), { name: "a", password: "[redacted]", nested: { refreshToken: "[redacted]", ok: 1 } });
});
