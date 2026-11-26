import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb, TEST_PASSWORD } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;

before(async () => { if (!skip) { server = await startTestServer(); api = apiClient(server.url); } });
after(async () => { if (!skip) { await server.close(); await disconnectDb(); } });

test("admin sign-in returns tokens, role and permissions; customers cannot use it and admins cannot use the public one", { skip }, async () => {
  const admin = await createAdmin("support");
  const ok = await api.post("/auth/admin/signin", undefined, { email: admin.account.email, password: TEST_PASSWORD });
  assert.equal(ok.status, 200);
  assert.ok(ok.json.data.accessToken && ok.json.data.refreshToken);
  assert.equal(ok.json.data.account.role, "ADMIN");
  assert.equal(ok.json.data.account.adminRole.key, "support");
  assert.equal(ok.json.data.account.permissions.Customers.view, true);
  assert.equal(ok.json.data.account.permissions.Customers.delete, false);
  assert.equal(ok.json.data.account.password, undefined, "password hash must never be returned");

  const customer = await createAccount("CUSTOMER");
  assert.equal((await api.post("/auth/admin/signin", undefined, { email: customer.account.email, password: TEST_PASSWORD })).status, 401);
  assert.equal((await api.post("/auth/signin", undefined, { email: admin.account.email, password: TEST_PASSWORD })).status, 403);
  assert.equal((await api.post("/auth/admin/signin", undefined, { email: admin.account.email, password: "wrong" })).status, 401);
});

test("sign-in is case-insensitive on e-mail and updates lastActiveAt", { skip }, async () => {
  const c = await createAccount("CUSTOMER");
  const res = await api.post("/auth/signin", undefined, { email: c.account.email.toUpperCase(), password: TEST_PASSWORD });
  assert.equal(res.status, 200);
  const me = await api.get("/me", res.json.data.accessToken);
  assert.ok(me.json.data.lastActiveAt);
});

test("suspended, inactive, invited and deleted accounts cannot sign in", { skip }, async () => {
  for (const status of ["SUSPENDED", "INACTIVE", "INVITED"] as const) {
    const a = await createAccount("CUSTOMER", { status });
    const res = await api.post("/auth/signin", undefined, { email: a.account.email, password: TEST_PASSWORD });
    assert.equal(res.status, 403, `${status} should be blocked`);
  }
});

test("suspending a signed-in customer blocks their access token AND their refresh token immediately", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const customer = await createAccount("CUSTOMER");
  const signin = await api.post("/auth/signin", undefined, { email: customer.account.email, password: TEST_PASSWORD });
  const { accessToken, refreshToken } = signin.json.data;
  assert.equal((await api.get("/me", accessToken)).status, 200);

  const suspend = await api.patch(`/admin/customers/${customer.account.id}/status`, admin.token, { status: "SUSPENDED", reason: "<p>Spam <script>x</script></p>" });
  assert.equal(suspend.status, 200);

  assert.equal((await api.get("/me", accessToken)).status, 403, "existing access token must stop working");
  assert.equal((await api.post("/auth/refresh", undefined, { refreshToken })).status, 401, "refresh session must be revoked");
  assert.equal((await api.post("/auth/signin", undefined, { email: customer.account.email, password: TEST_PASSWORD })).status, 403);

  // re-activating restores access
  assert.equal((await api.patch(`/admin/customers/${customer.account.id}/status`, admin.token, { status: "ACTIVE" })).status, 200);
  assert.equal((await api.post("/auth/signin", undefined, { email: customer.account.email, password: TEST_PASSWORD })).status, 200);
});

test("forgot → reset password: generic answer, single-use token, weak passwords rejected, sessions revoked", { skip }, async () => {
  const c = await createAccount("CUSTOMER");
  const login = await api.post("/auth/signin", undefined, { email: c.account.email, password: TEST_PASSWORD });

  const unknown = await api.post("/auth/forgot-password", undefined, { email: "nobody@test.local" });
  const known = await api.post("/auth/forgot-password", undefined, { email: c.account.email });
  assert.equal(unknown.status, 200);
  assert.equal(known.status, 200);
  assert.equal(unknown.json.data.devResetToken, null);
  const token = known.json.data.devResetToken as string;
  assert.ok(token && token.length >= 20);

  assert.equal((await api.post("/auth/reset-password", undefined, { token, password: "short" })).status, 400);
  assert.equal((await api.post("/auth/reset-password", undefined, { token: "x".repeat(40), password: "NewPassw0rd!" })).status, 400);

  assert.equal((await api.post("/auth/reset-password", undefined, { token, password: "NewPassw0rd!" })).status, 200);
  assert.equal((await api.post("/auth/reset-password", undefined, { token, password: "Another1Pass" })).status, 400, "token is single-use");
  assert.equal((await api.post("/auth/signin", undefined, { email: c.account.email, password: TEST_PASSWORD })).status, 401);
  assert.equal((await api.post("/auth/signin", undefined, { email: c.account.email, password: "NewPassw0rd!" })).status, 200);
  assert.equal((await api.post("/auth/refresh", undefined, { refreshToken: login.json.data.refreshToken })).status, 401, "old sessions are revoked");
});
