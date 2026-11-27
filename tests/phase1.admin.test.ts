import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb, TEST_PASSWORD } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;
const uniq = () => Math.random().toString(36).slice(2, 8);

before(async () => { if (!skip) { server = await startTestServer(); api = apiClient(server.url); } });
after(async () => { if (!skip) { await server.close(); await disconnectDb(); } });

/* ------------------------------ customers ------------------------------ */
test("admin customers: access control (401 / 403) and RBAC by permission", { skip }, async () => {
  const customer = await createAccount("CUSTOMER");
  const support = await createAdmin("support"); // Customers: view + edit, no delete
  const target = await createAccount("CUSTOMER");

  assert.equal((await api.get("/admin/customers")).status, 401);
  assert.equal((await api.get("/admin/customers", customer.token)).status, 403, "customers cannot reach admin routes");
  assert.equal((await api.get("/admin/customers", support.token)).status, 200);
  assert.equal((await api.patch(`/admin/customers/${target.account.id}/status`, support.token, { status: "SUSPENDED" })).status, 200);
  assert.equal((await api.del(`/admin/customers/${target.account.id}`, support.token)).status, 403, "support has no delete permission");
});

test("admin customers: list supports search, status filter, pagination and sorting; rejects bad queries", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const tag = uniq();
  for (let i = 0; i < 3; i++) await createAccount("CUSTOMER", { name: `Zed ${tag} ${i}`, email: `zed.${tag}.${i}@test.local` });
  const susp = await createAccount("CUSTOMER", { name: `Zed ${tag} sus`, email: `zed.${tag}.sus@test.local`, status: "SUSPENDED" });

  const found = await api.get(`/admin/customers?search=${tag}&limit=2&page=1&sortBy=name&sortOrder=asc`, admin.token);
  assert.equal(found.status, 200);
  assert.equal(found.json.data.length, 2);
  assert.equal(found.json.meta.total, 4);
  assert.equal(found.json.meta.totalPages, 2);
  assert.equal(found.json.data[0].password, undefined);

  const onlySusp = await api.get(`/admin/customers?search=${tag}&status=SUSPENDED`, admin.token);
  assert.deepEqual(onlySusp.json.data.map((c: { id: string }) => c.id), [susp.account.id]);

  assert.equal((await api.get("/admin/customers?status=BOGUS", admin.token)).status, 400);
  assert.equal((await api.get("/admin/customers?sortBy=password", admin.token)).status, 400);
  assert.equal((await api.get("/admin/customers?page=0", admin.token)).status, 400);
  assert.equal((await api.get("/admin/customers?hack=1", admin.token)).status, 400);
});

test("admin customers: detail, bulk status, soft delete and CSV export", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const a = await createAccount("CUSTOMER", { name: "=cmd|calc" }); // CSV-injection probe
  const b = await createAccount("CUSTOMER");

  const detail = await api.get(`/admin/customers/${a.account.id}`, admin.token);
  assert.equal(detail.status, 200);
  assert.ok(Array.isArray(detail.json.data.addresses) && Array.isArray(detail.json.data.recentOrders));
  assert.equal((await api.get("/admin/customers/not-a-uuid", admin.token)).status, 400);
  assert.equal((await api.get(`/admin/customers/${admin.account.id}`, admin.token)).status, 404, "an admin is not a customer");

  const bulk = await api.patch("/admin/customers/bulk-status", admin.token, { ids: [a.account.id, b.account.id], status: "INACTIVE" });
  assert.equal(bulk.status, 200);
  assert.equal(bulk.json.data.updated, 2);
  assert.equal((await api.post("/auth/signin", undefined, { email: b.account.email, password: TEST_PASSWORD })).status, 403);
  assert.equal((await api.patch("/admin/customers/bulk-status", admin.token, { ids: [], status: "ACTIVE" })).status, 400);

  const csv = await api.get(`/admin/customers/export?search=cmd`, admin.token);
  assert.equal(csv.status, 200);
  assert.match(csv.text.split("\n")[0], /^id,name,email/);
  assert.ok(csv.text.includes("'=cmd|calc"), "formula-looking values are neutralised in CSV");

  const del = await api.del(`/admin/customers/${b.account.id}`, admin.token, { reason: "<p>fraud</p>" });
  assert.equal(del.status, 200);
  assert.equal((await api.get(`/admin/customers/${b.account.id}`, admin.token)).status, 404);
  assert.equal((await api.post("/auth/signin", undefined, { email: b.account.email, password: TEST_PASSWORD })).status, 401);
});

/* ------------------------------ providers ------------------------------ */
test("admin providers: list with business info; status needs the Providers:edit permission", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const support = await createAdmin("support"); // Providers: view only
  const { prisma } = await import("../src/config/prisma.js");
  const tag = uniq();
  const provider = await createAccount("PROVIDER", { name: `Prov ${tag}` });
  await prisma.businessProfile.create({ data: { accountId: provider.account.id, businessName: `Biz ${tag}`, phone: "+880 1", address: "Dhaka" } });
  await prisma.service.create({ data: { title: "AC", description: "x", price: 10, providerId: provider.account.id } });

  const list = await api.get(`/admin/providers?search=Biz ${tag}`, support.token);
  assert.equal(list.status, 200);
  assert.equal(list.json.data[0].businessName, `Biz ${tag}`);
  assert.equal(list.json.data[0].servicesCount, 1);

  assert.equal((await api.patch(`/admin/providers/${provider.account.id}/status`, support.token, { status: "SUSPENDED" })).status, 403);
  assert.equal((await api.patch(`/admin/providers/${provider.account.id}/status`, admin.token, { status: "SUSPENDED" })).status, 200);
  assert.equal((await api.get(`/admin/providers/${provider.account.id}`, admin.token)).json.data.status, "SUSPENDED");
});

/* -------------------------------- staff -------------------------------- */
test("staff: invite → activate through the invite link → sign in; resending, validation and duplicates", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const moderator = await createAdmin("moderator");
  const roles = (await api.get("/admin/roles", admin.token)).json.data as { id: string; key: string }[];
  const modRole = roles.find((r) => r.key === "moderator")!;
  const email = `new.staff.${uniq()}@test.local`;

  assert.equal((await api.get("/admin/staff", moderator.token)).status, 403, "moderator has no Staff permission");

  const invite = await api.post("/admin/staff", admin.token, { name: "New Staff", email, roleId: modRole.id });
  assert.equal(invite.status, 201);
  assert.equal(invite.json.data.staff.status, "INVITED");
  assert.equal(invite.json.data.staff.roleName, "Moderator");
  const token = invite.json.data.inviteToken as string;

  assert.equal((await api.post("/auth/admin/signin", undefined, { email, password: TEST_PASSWORD })).status, 401);
  assert.equal((await api.post("/admin/staff", admin.token, { name: "Dup", email: email.toUpperCase(), roleId: modRole.id })).status, 409);
  assert.equal((await api.post("/admin/staff", admin.token, { name: "X", email: "bad", roleId: modRole.id })).status, 400);
  assert.equal((await api.post("/admin/staff", admin.token, { name: "Ghost Role", email: `g.${uniq()}@test.local`, roleId: "00000000-0000-4000-8000-000000000000" })).status, 404);

  // resend invalidates the first link
  const again = await api.post(`/admin/staff/${invite.json.data.staff.id}/resend-invite`, admin.token);
  assert.equal(again.status, 200);
  assert.equal((await api.post("/auth/reset-password", undefined, { token, password: "StaffPassw0rd!" })).status, 400, "old invite link no longer works");
  assert.equal((await api.post("/auth/reset-password", undefined, { token: again.json.data.inviteToken, password: "StaffPassw0rd!" })).status, 200);

  const signin = await api.post("/auth/admin/signin", undefined, { email, password: "StaffPassw0rd!" });
  assert.equal(signin.status, 200);
  assert.equal(signin.json.data.account.adminRole.key, "moderator");
  assert.equal((await api.get("/admin/customers", signin.json.data.accessToken)).status, 403, "moderator cannot view customers");
});

test("staff: you cannot change yourself", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const roles = (await api.get("/admin/roles", admin.token)).json.data as { id: string; key: string }[];
  const supportRole = roles.find((r) => r.key === "support")!;

  assert.equal((await api.patch(`/admin/staff/${admin.account.id}`, admin.token, { roleId: supportRole.id })).status, 403, "cannot demote yourself");
  assert.equal((await api.patch(`/admin/staff/${admin.account.id}`, admin.token, { status: "INACTIVE" })).status, 403, "cannot deactivate yourself");
  assert.equal((await api.del(`/admin/staff/${admin.account.id}`, admin.token)).status, 403, "cannot delete yourself");
  assert.equal((await api.patch(`/admin/staff/${admin.account.id}`, admin.token, { name: "Renamed Admin" })).status, 200, "renaming yourself is fine");
});

test("staff: the last active Super Admin cannot be demoted, deactivated or deleted by anyone", { skip }, async () => {
  const { prisma } = await import("../src/config/prisma.js");
  const boss = await createAdmin("super_admin");
  // make `boss` the ONLY active super admin in the (throw-away) test database
  await prisma.account.updateMany({ where: { adminRole: { key: "super_admin" }, id: { not: boss.account.id } }, data: { status: "INACTIVE" } });

  // a staff manager that is NOT a super admin (custom role with full Staff permissions)
  const roleRes = await api.post("/admin/roles", boss.token, { name: `Staff Mgr ${uniq()}`, permissions: { Staff: { view: true, create: true, edit: true, delete: true } } });
  const manager = await createAccount("ADMIN", { adminRoleId: roleRes.json.data.id });
  const roles = (await api.get("/admin/roles", boss.token)).json.data as { id: string; key: string }[];
  const supportRole = roles.find((r) => r.key === "support")!;

  // Phase 13: somebody who holds less power than a Super Admin can't touch one at all (403 — stronger than the old 409 "last super admin" guard)
  assert.equal((await api.patch(`/admin/staff/${boss.account.id}`, manager.token, { status: "INACTIVE" })).status, 403);
  assert.equal((await api.patch(`/admin/staff/${boss.account.id}`, manager.token, { roleId: supportRole.id })).status, 403);
  assert.equal((await api.del(`/admin/staff/${boss.account.id}`, manager.token)).status, 403);
  // …and nobody can change their own role or status either
  assert.equal((await api.patch(`/admin/staff/${boss.account.id}`, boss.token, { status: "INACTIVE" })).status, 403);
  assert.equal((await api.del(`/admin/staff/${boss.account.id}`, boss.token)).status, 403);
  assert.equal((await prisma.account.findUniqueOrThrow({ where: { id: boss.account.id } })).status, "ACTIVE");

  // a Super Admin can manage another Super Admin, and the platform keeps at least one active (the service-level guard)
  const other = await createAdmin("super_admin");
  assert.equal((await api.patch(`/admin/staff/${other.account.id}`, boss.token, { status: "INACTIVE" })).status, 200);
  const { adminStaffService } = await import("../src/modules/admin_staff/admin_staff.service.js");
  await assert.rejects(() => adminStaffService.update(boss.account.id, { status: "INACTIVE" } as never, other.account.id), /last active Super Admin/, "defence in depth: even a direct service call refuses");
});

test("staff: deactivating a member revokes their sessions and blocks the admin console", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const member = await createAdmin("admin");
  const login = await api.post("/auth/admin/signin", undefined, { email: member.account.email, password: TEST_PASSWORD });
  assert.equal(login.status, 200);
  assert.equal((await api.get("/admin/customers", login.json.data.accessToken)).status, 200);

  assert.equal((await api.patch(`/admin/staff/${member.account.id}`, admin.token, { status: "INACTIVE" })).status, 200);
  assert.equal((await api.get("/admin/customers", login.json.data.accessToken)).status, 403);
  assert.equal((await api.post("/auth/refresh", undefined, { refreshToken: login.json.data.refreshToken })).status, 401);
  assert.equal((await api.post("/auth/admin/signin", undefined, { email: member.account.email, password: TEST_PASSWORD })).status, 403);
});

/* -------------------------------- roles -------------------------------- */
test("roles: built-in roles are protected; custom roles can be created, copied, edited and deleted", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const list = await api.get("/admin/roles", admin.token);
  assert.equal(list.status, 200);
  const keys = (list.json.data as { key: string }[]).map((r) => r.key);
  for (const k of ["super_admin", "admin", "support", "finance", "moderator"]) assert.ok(keys.includes(k), `missing built-in role ${k}`);
  const byKey = (k: string) => (list.json.data as { id: string; key: string; system: boolean; userCount: number }[]).find((r) => r.key === k)!;

  assert.equal((await api.del(`/admin/roles/${byKey("support").id}`, admin.token)).status, 403, "built-in roles cannot be deleted");
  assert.equal((await api.patch(`/admin/roles/${byKey("super_admin").id}`, admin.token, { description: "x", name: "Boss" })).status, 403, "super admin cannot be modified");
  assert.equal((await api.patch(`/admin/roles/${byKey("support").id}`, admin.token, { name: "Helpers" })).status, 403, "built-in roles cannot be renamed");

  const name = `QA Lead ${uniq()}`;
  const created = await api.post("/admin/roles", admin.token, { name, description: "<p>Tests <script>alert(1)</script>things</p>", copyFromId: byKey("support").id });
  assert.equal(created.status, 201);
  assert.equal(created.json.data.system, false);
  assert.equal(created.json.data.permissions.Customers.view, true, "copied from Support");
  assert.ok(!created.json.data.description.includes("<script"), "descriptions are sanitised on write");
  assert.equal((await api.post("/admin/roles", admin.token, { name: name.toUpperCase() })).status, 409);
  assert.equal((await api.post("/admin/roles", admin.token, { name: "x" })).status, 400);

  const roleId = created.json.data.id as string;
  const edited = await api.patch(`/admin/roles/${roleId}`, admin.token, { permissions: { Customers: { delete: true }, Reports: { view: true } } });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.data.permissions.Customers.delete, true);
  assert.equal(edited.json.data.permissions.Customers.view, true, "a partial payload only changes what it names");
  assert.equal(edited.json.data.permissions.Reports.view, true);
  assert.equal((await api.patch(`/admin/roles/${roleId}`, admin.token, { permissions: { Nope: { view: true } } })).status, 200, "unknown modules are ignored, not stored");

  assert.equal((await api.del(`/admin/roles/${roleId}`, admin.token)).status, 200);
  assert.equal((await api.get(`/admin/roles/${roleId}`, admin.token)).status, 404);
});

test("roles: permission changes apply immediately, and a role with members cannot be deleted", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const role = (await api.post("/admin/roles", admin.token, { name: `Temp ${uniq()}`, permissions: { Customers: { view: true } } })).json.data;
  const member = await createAccount("ADMIN", { adminRoleId: role.id });

  assert.equal((await api.get("/admin/customers", member.token)).status, 200);
  assert.equal((await api.patch(`/admin/roles/${role.id}`, admin.token, { permissions: { Customers: { view: false } } })).status, 200);
  assert.equal((await api.get("/admin/customers", member.token)).status, 403, "the same token loses access at once");

  assert.equal((await api.del(`/admin/roles/${role.id}`, admin.token)).status, 409, "role still has a member");
});
