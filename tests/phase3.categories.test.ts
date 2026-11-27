import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;
const uniq = () => Math.random().toString(36).slice(2, 8);

before(async () => { if (!skip) { server = await startTestServer(); api = apiClient(server.url); } });
after(async () => { if (!skip) { await server.close(); await disconnectDb(); } });

const makeCategory = async (token: string, extra: Record<string, unknown> = {}) => {
  const name = `Cat ${uniq()}`;
  const res = await api.post("/admin/categories", token, { name, ...extra });
  assert.equal(res.status, 201, res.text);
  return res.json.data as { id: string; name: string; slug: string; subCategories: { id: string; name: string }[] };
};
const makeService = (token: string, extra: Record<string, unknown> = {}) =>
  api.post("/service/create-service", token, { title: "Test service", description: "A long enough description", price: 100, ...extra });

test("categories: access control — anonymous 401, customer/provider 403, RBAC by permission", { skip }, async () => {
  const customer = await createAccount("CUSTOMER");
  const provider = await createAccount("PROVIDER");
  const moderator = await createAdmin("moderator"); // Services: view/create/edit/approve, no delete
  const support = await createAdmin("support");     // no Services permission

  assert.equal((await api.get("/admin/categories")).status, 401);
  assert.equal((await api.get("/admin/categories", customer.token)).status, 403);
  assert.equal((await api.get("/admin/categories", provider.token)).status, 403);
  assert.equal((await api.get("/admin/categories", support.token)).status, 403);
  assert.equal((await api.get("/admin/categories", moderator.token)).status, 200);

  const cat = await makeCategory(moderator.token);
  assert.equal((await api.del(`/admin/categories/${cat.id}`, moderator.token)).status, 403, "moderator cannot delete");
  assert.equal((await api.get("/provider/categories", customer.token)).status, 403, "provider routes are provider-only");
});

test("categories: create → slug, sub-categories, sanitized HTML, audit; duplicates and bad input are rejected", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const name = `Home Care ${uniq()}`;
  const res = await api.post("/admin/categories", admin.token, {
    name, commissionRate: 12.5, description: '<p onclick="x()">Hi</p><script>alert(1)</script>',
    image: "https://example.com/pic.jpg", subCategories: ["Alpha", "alpha", "Beta"],
  });
  assert.equal(res.status, 201);
  const cat = res.json.data;
  assert.match(cat.slug, /^home-care-/);
  assert.equal(cat.description, "<p>Hi</p>");
  assert.equal(cat.commissionRate, 12.5);
  assert.deepEqual(cat.subCategories.map((s: { name: string }) => s.name), ["Alpha", "Beta"], "case-insensitive duplicates collapse");
  assert.equal(cat.status, "ACTIVE");

  const audit = await api.get(`/admin/audit-logs?action=category.create&entityId=${cat.id}`, admin.token);
  assert.equal(audit.json.data.length, 1);

  assert.equal((await api.post("/admin/categories", admin.token, { name: name.toUpperCase() })).status, 409, "name unique, case-insensitive");
  assert.equal((await api.post("/admin/categories", admin.token, { name: `X ${uniq()}`, commissionRate: 51 })).status, 400);
  assert.equal((await api.post("/admin/categories", admin.token, { name: `X ${uniq()}`, commissionRate: -1 })).status, 400);
  assert.equal((await api.post("/admin/categories", admin.token, { name: `X ${uniq()}`, image: "http://insecure.com/a.png" })).status, 400, "https only");
  assert.equal((await api.post("/admin/categories", admin.token, { name: `X ${uniq()}`, image: "javascript:alert(1)" })).status, 400);
  assert.equal((await api.post("/admin/categories", admin.token, { name: "A" })).status, 400);
  assert.equal((await api.post("/admin/categories", admin.token, { name: `X ${uniq()}`, bogus: 1 })).status, 400);
});

test("categories: update records a diff, slug stays unique, image can be cleared", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const a = await makeCategory(admin.token, { commissionRate: 10, image: "https://example.com/a.png" });
  const b = await makeCategory(admin.token);

  const upd = await api.patch(`/admin/categories/${a.id}`, admin.token, { commissionRate: 15, image: null });
  assert.equal(upd.status, 200);
  assert.equal(upd.json.data.commissionRate, 15);
  assert.equal(upd.json.data.image, null);

  const log = (await api.get(`/admin/audit-logs?action=category.update&entityId=${a.id}`, admin.token)).json.data[0];
  const detail = (await api.get(`/admin/audit-logs/${log.id}`, admin.token)).json.data;
  assert.deepEqual(detail.before, { commissionRate: 10, image: "https://example.com/a.png" });
  assert.deepEqual(detail.after, { commissionRate: 15, image: null });

  assert.equal((await api.patch(`/admin/categories/${a.id}`, admin.token, { slug: b.slug })).status, 409);
  assert.equal((await api.patch(`/admin/categories/${a.id}`, admin.token, { name: b.name })).status, 409);
  assert.equal((await api.patch(`/admin/categories/${a.id}`, admin.token, {})).status, 400);
  assert.equal((await api.patch(`/admin/categories/${a.id}`, admin.token, { commissionRate: 80 })).status, 400);
  assert.equal((await api.patch("/admin/categories/00000000-0000-4000-8000-000000000000", admin.token, { name: "Nope Nope" })).status, 404);
});

test("categories: disabling a category used by services needs force; public API hides inactive; delete is blocked while in use", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const provider = await createAccount("PROVIDER");
  const cat = await makeCategory(admin.token);
  assert.equal((await makeService(provider.token, { categoryId: cat.id })).status, 201);

  const blocked = await api.patch(`/admin/categories/${cat.id}/status`, admin.token, { status: "INACTIVE" });
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.message, /1 service/);
  assert.equal((await api.del(`/admin/categories/${cat.id}`, admin.token)).status, 409, "cannot delete while services use it");

  const forced = await api.patch(`/admin/categories/${cat.id}/status`, admin.token, { status: "INACTIVE", force: true });
  assert.equal(forced.status, 200);
  const pub = await api.get("/categories");
  assert.ok(!pub.json.data.some((c: { id: string }) => c.id === cat.id), "inactive categories are not public");
  assert.equal((await api.get(`/categories/${cat.slug}`)).status, 404);

  await api.patch(`/admin/categories/${cat.id}/status`, admin.token, { status: "ACTIVE" });
  assert.equal((await api.get(`/categories/${cat.slug}`)).status, 200);
  assert.ok((await api.get("/categories")).json.data.some((c: { id: string }) => c.id === cat.id));

  const empty = await makeCategory(admin.token);
  assert.equal((await api.patch(`/admin/categories/${empty.id}/status`, admin.token, { status: "INACTIVE" })).status, 200, "no force needed when unused");
  assert.equal((await api.del(`/admin/categories/${empty.id}`, admin.token)).status, 200);
  assert.equal((await api.get(`/admin/categories/${empty.id}`, admin.token)).status, 404);
});

test("categories: reorder and sub-category CRUD", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const a = await makeCategory(admin.token);
  const b = await makeCategory(admin.token);

  assert.equal((await api.patch("/admin/categories/reorder", admin.token, { ids: [b.id, a.id] })).status, 200);
  const list = (await api.get("/admin/categories?limit=100", admin.token)).json.data as { id: string }[];
  assert.ok(list.findIndex((c) => c.id === b.id) < list.findIndex((c) => c.id === a.id), "b now sorts before a");
  assert.equal((await api.patch("/admin/categories/reorder", admin.token, { ids: [a.id, a.id] })).status, 400, "duplicates rejected");
  assert.equal((await api.patch("/admin/categories/reorder", admin.token, { ids: ["00000000-0000-4000-8000-000000000000"] })).status, 404);

  const sub = await api.post(`/admin/categories/${a.id}/subcategories`, admin.token, { name: "Deep" });
  assert.equal(sub.status, 201);
  assert.equal((await api.post(`/admin/categories/${a.id}/subcategories`, admin.token, { name: "deep" })).status, 409);
  const subId = sub.json.data.id;
  assert.equal((await api.patch(`/admin/categories/${a.id}/subcategories/${subId}`, admin.token, { name: "Deeper" })).status, 200);
  assert.equal((await api.patch(`/admin/categories/${b.id}/subcategories/${subId}`, admin.token, { name: "Hijack" })).status, 404, "sub-category must belong to the category in the URL");
  assert.equal((await api.del(`/admin/categories/${a.id}/subcategories/${subId}`, admin.token)).status, 200);
  assert.equal((await api.get(`/admin/categories/${a.id}`, admin.token)).json.data.subCategories.length, 0);
});

test("categories: image upload endpoint validates the file (no file / wrong type)", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const customer = await createAccount("CUSTOMER");
  const send = (token: string, form?: FormData) => fetch(`${server.url}/api/v1/admin/categories/image`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });

  assert.equal((await send(admin.token)).status, 400, "no file");
  const bad = new FormData(); bad.append("image", new Blob(["hello"], { type: "text/plain" }), "a.txt");
  assert.equal((await send(admin.token, bad)).status, 400, "only jpeg/png/webp");
  const png = new FormData(); png.append("image", new Blob(["x"], { type: "image/png" }), "a.png");
  assert.equal((await send(customer.token, png)).status, 403, "customers cannot upload category images");
});

test("categories: without Cloudinary credentials the upload says so clearly (503) instead of a generic 500", { skip: skip || (process.env.CLOUDINARY_CLOUD_NAME ? "Cloudinary is configured — would really upload" : false) }, async () => {
  const admin = await createAdmin("super_admin");
  const png = new FormData(); png.append("image", new Blob(["x"], { type: "image/png" }), "a.png");
  const res = await fetch(`${server.url}/api/v1/admin/categories/image`, { method: "POST", headers: { Authorization: `Bearer ${admin.token}` }, body: png });
  assert.equal(res.status, 503);
  assert.match(((await res.json()) as { message: string }).message, /paste an image link/i);
});

test("category requests: provider asks → admin approves → category goes live; reject needs a note; no double review", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const provider = await createAccount("PROVIDER");
  const customer = await createAccount("CUSTOMER");
  const name = `Drone Photography ${uniq()}`;

  assert.equal((await api.post("/provider/category-requests", customer.token, { name })).status, 403);
  const existing = await makeCategory(admin.token);
  assert.equal((await api.post("/provider/category-requests", provider.token, { name: existing.name })).status, 409, "already exists → use it");

  const created = await api.post("/provider/category-requests", provider.token, { name, reason: "<p>Many clients ask</p><script>x</script>" });
  assert.equal(created.status, 201);
  assert.equal(created.json.data.reason, "<p>Many clients ask</p>");
  assert.equal((await api.post("/provider/category-requests", provider.token, { name: name.toLowerCase() })).status, 409, "same pending request twice");
  const rid = created.json.data.id;

  assert.equal((await api.get("/provider/category-requests", provider.token)).json.data.length, 1);
  assert.equal((await api.get("/admin/category-requests?status=PENDING", admin.token)).status, 200);
  assert.equal((await api.patch(`/admin/category-requests/${rid}`, provider.token, { decision: "approve" })).status, 403);
  assert.equal((await api.patch(`/admin/category-requests/${rid}`, admin.token, { decision: "reject" })).status, 400, "note required to reject");

  const ok = await api.patch(`/admin/category-requests/${rid}`, admin.token, { decision: "approve" });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.data.request.status, "APPROVED");
  assert.equal(ok.json.data.category.name, name);
  assert.ok((await api.get("/categories")).json.data.some((c: { name: string }) => c.name === name), "approved category is public");
  assert.equal((await api.patch(`/admin/category-requests/${rid}`, admin.token, { decision: "reject", note: "late" })).status, 409, "already reviewed");

  const r2 = (await api.post("/provider/category-requests", provider.token, { name: `Rejected ${uniq()}` })).json.data.id;
  const rej = await api.patch(`/admin/category-requests/${r2}`, admin.token, { decision: "reject", note: "Too niche" });
  assert.equal(rej.json.data.request.status, "REJECTED");
  assert.equal(rej.json.data.category, null);

  const log = await api.get("/admin/audit-logs?action=category_request.approved", admin.token);
  assert.ok(log.json.data.length >= 1);
});

test("provider toggle: switching a category off blocks NEW services in it, only for that provider", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const p1 = await createAccount("PROVIDER");
  const p2 = await createAccount("PROVIDER");
  const cat = await makeCategory(admin.token, { subCategories: ["One"] });

  const mine = (await api.get("/provider/categories", p1.token)).json.data as { id: string; enabled: boolean }[];
  assert.equal(mine.find((c) => c.id === cat.id)?.enabled, true, "enabled by default");

  const off = await api.patch(`/provider/categories/${cat.id}/toggle`, p1.token, {});
  assert.equal(off.json.data.enabled, false, "no body → flips");
  assert.equal((await makeService(p1.token, { categoryId: cat.id })).status, 400, "blocked for p1");
  assert.equal((await makeService(p2.token, { categoryId: cat.id })).status, 201, "p2 unaffected");

  assert.equal((await api.patch(`/provider/categories/${cat.id}/toggle`, p1.token, { enabled: true })).json.data.enabled, true);
  assert.equal((await api.patch(`/provider/categories/${cat.id}/toggle`, p1.token, { enabled: true })).json.data.enabled, true, "explicit value is idempotent");
  assert.equal((await makeService(p1.token, { categoryId: cat.id, subCategoryId: cat.subCategories[0]!.id })).status, 201);
  assert.equal((await api.patch("/provider/categories/00000000-0000-4000-8000-000000000000/toggle", p1.token, {})).status, 404);
});

test("services: category rules — sub-category must match, inactive blocked, update clears stale sub-category, old calls still work", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const provider = await createAccount("PROVIDER");
  const a = await makeCategory(admin.token, { subCategories: ["A1"] });
  const b = await makeCategory(admin.token, { subCategories: ["B1"] });

  assert.equal((await makeService(provider.token)).status, 400, "category is required for new services");
  assert.equal((await makeService(provider.token, { subCategoryId: a.subCategories[0]!.id })).status, 400, "sub-category without category");
  assert.equal((await makeService(provider.token, { categoryId: a.id, subCategoryId: b.subCategories[0]!.id })).status, 400, "sub-category of another category");
  assert.equal((await makeService(provider.token, { categoryId: "00000000-0000-4000-8000-000000000000" })).status, 400, "unknown category");

  const svc = await makeService(provider.token, { categoryId: a.id, subCategoryId: a.subCategories[0]!.id });
  assert.equal(svc.status, 201);
  const id = svc.json.data.id;
  const moved = await api.patch(`/service/update-service/${id}`, provider.token, { categoryId: b.id });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.data.categoryId, b.id);
  assert.equal(moved.json.data.subCategoryId, null, "stale sub-category is dropped");

  await api.patch(`/admin/categories/${b.id}/status`, admin.token, { status: "INACTIVE", force: true });
  assert.equal((await makeService(provider.token, { categoryId: b.id })).status, 400, "inactive category blocked");
  assert.equal((await api.patch(`/service/update-service/${id}`, provider.token, { title: "Renamed ok" })).status, 200, "existing service stays editable");
});

test("commission: category override wins, otherwise the platform default from Settings", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const { getCommissionRate } = await import("../src/modules/categories/categories.service.js");
  const { getSetting } = await import("../src/modules/platform/platform.service.js");
  const withRate = await makeCategory(admin.token, { commissionRate: 17.5 });
  const inherit = await makeCategory(admin.token);

  assert.equal(await getCommissionRate(withRate.id), 17.5);
  assert.equal(await getCommissionRate(inherit.id), (await getSetting("commission")).defaultRate);
  assert.equal(await getCommissionRate(null), (await getSetting("commission")).defaultRate);
});
