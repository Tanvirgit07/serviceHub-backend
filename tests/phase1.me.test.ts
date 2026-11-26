import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, disconnectDb, hasTestDb, TEST_PASSWORD } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;

before(async () => { if (!skip) { server = await startTestServer(); api = apiClient(server.url); } });
after(async () => { if (!skip) { await server.close(); await disconnectDb(); } });

test("GET/PATCH /me: profile never leaks the password; invalid payloads are rejected", { skip }, async () => {
  const { token } = await createAccount("CUSTOMER", { name: "Old Name" });
  assert.equal((await api.get("/me")).status, 401);

  const me = await api.get("/me", token);
  assert.equal(me.status, 200);
  assert.equal(me.json.data.name, "Old Name");
  assert.equal(me.json.data.password, undefined);

  const up = await api.patch("/me", token, { name: "New Name", phone: "+880 1711-000000" });
  assert.equal(up.status, 200);
  assert.equal(up.json.data.name, "New Name");
  assert.equal(up.json.data.phone, "+880 1711-000000");

  assert.equal((await api.patch("/me", token, {})).status, 400);
  assert.equal((await api.patch("/me", token, { name: "x" })).status, 400);
  assert.equal((await api.patch("/me", token, { avatarUrl: "not a url" })).status, 400);
  assert.equal((await api.patch("/me", token, { role: "ADMIN" })).status, 400, "unknown fields are ignored, so nothing is left to update");
  const sneaky = await api.patch("/me", token, { name: "Still Customer", role: "ADMIN", status: "ACTIVE" });
  assert.equal(sneaky.status, 200);
  assert.equal(sneaky.json.data.role, "CUSTOMER", "role cannot be changed through /me");
});

test("PATCH /me/password: needs the current password, enforces the policy, signs out other sessions", { skip }, async () => {
  const c = await createAccount("CUSTOMER");
  const login = await api.post("/auth/signin", undefined, { email: c.account.email, password: TEST_PASSWORD });
  const token = login.json.data.accessToken as string;

  assert.equal((await api.patch("/me/password", token, { currentPassword: "wrong", newPassword: "NewPassw0rd!" })).status, 400);
  assert.equal((await api.patch("/me/password", token, { currentPassword: TEST_PASSWORD, newPassword: "short" })).status, 400);
  assert.equal((await api.patch("/me/password", token, { currentPassword: TEST_PASSWORD, newPassword: TEST_PASSWORD })).status, 400);

  assert.equal((await api.patch("/me/password", token, { currentPassword: TEST_PASSWORD, newPassword: "NewPassw0rd!" })).status, 200);
  assert.equal((await api.post("/auth/signin", undefined, { email: c.account.email, password: TEST_PASSWORD })).status, 401);
  assert.equal((await api.post("/auth/signin", undefined, { email: c.account.email, password: "NewPassw0rd!" })).status, 200);
  assert.equal((await api.post("/auth/refresh", undefined, { refreshToken: login.json.data.refreshToken })).status, 401);
});

test("addresses: first is default, a new default replaces it, deleting the default promotes another, others' addresses are hidden", { skip }, async () => {
  const { token } = await createAccount("CUSTOMER");
  const other = await createAccount("CUSTOMER");

  const a1 = await api.post("/me/addresses", token, { label: "Home", line1: "House 1, Road 2", city: "Dhaka" });
  assert.equal(a1.status, 201);
  assert.equal(a1.json.data.isDefault, true, "the first address becomes the default");

  const a2 = await api.post("/me/addresses", token, { label: "Office", line1: "Level 7", city: "Chattogram", isDefault: true });
  assert.equal(a2.json.data.isDefault, true);
  let list = (await api.get("/me/addresses", token)).json.data as { id: string; isDefault: boolean }[];
  assert.equal(list.filter((a) => a.isDefault).length, 1);
  assert.equal(list.find((a) => a.isDefault)?.id, a2.json.data.id);

  // switching the only default off directly is ignored (there must always be one)
  const off = await api.patch(`/me/addresses/${a2.json.data.id}`, token, { isDefault: false });
  assert.equal(off.json.data.isDefault, true);

  // another user cannot read, edit or delete it
  assert.equal((await api.patch(`/me/addresses/${a1.json.data.id}`, other.token, { label: "Hacked" })).status, 404);
  assert.equal((await api.del(`/me/addresses/${a1.json.data.id}`, other.token)).status, 404);
  assert.equal(((await api.get("/me/addresses", other.token)).json.data as unknown[]).length, 0);

  // deleting the default promotes the remaining one
  assert.equal((await api.del(`/me/addresses/${a2.json.data.id}`, token)).status, 200);
  list = (await api.get("/me/addresses", token)).json.data;
  assert.equal(list.length, 1);
  assert.equal(list[0].isDefault, true);

  assert.equal((await api.post("/me/addresses", token, { label: "", line1: "x", city: "y" })).status, 400);
  assert.equal((await api.del("/me/addresses/not-a-uuid", token)).status, 400);
});

test("preferences: sensible defaults, partial updates persist, unknown keys are rejected", { skip }, async () => {
  const { token } = await createAccount("PROVIDER");
  const defaults = (await api.get("/me/preferences", token)).json.data;
  assert.equal(defaults.notifications.booking, true);
  assert.equal(defaults.notifications.promotions, false);

  const saved = await api.patch("/me/preferences", token, { notifications: { promotions: true }, privacy: { analytics: true } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.data.notifications.promotions, true);
  assert.equal(saved.json.data.notifications.booking, true, "untouched keys keep their value");

  const again = (await api.get("/me/preferences", token)).json.data;
  assert.equal(again.notifications.promotions, true);
  assert.equal(again.privacy.analytics, true);

  assert.equal((await api.patch("/me/preferences", token, { notifications: { hack: true } })).status, 400);
  assert.equal((await api.patch("/me/preferences", token, {})).status, 400);
});
