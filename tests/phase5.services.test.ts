import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;
let admin: Awaited<ReturnType<typeof createAdmin>>;
const uniq = () => Math.random().toString(36).slice(2, 8);
const DESC = "<p>A long enough description for the moderation checks to be happy with it.</p>";

before(async () => { if (!skip) { server = await startTestServer(); api = apiClient(server.url); admin = await createAdmin("super_admin"); } });
/** Businesses this file leaves PENDING would crowd the verification queue that phase4 tests read, so they are rejected at the end. */
const leftPending: string[] = [];
after(async () => {
  if (skip) return;
  await (await db()).businessProfile.updateMany({ where: { id: { in: leftPending } }, data: { status: "REJECTED" } });
  await server.close();
  await disconnectDb();
});

const db = async () => (await import("../src/config/prisma.js")).prisma;

const makeCategory = async (subs: string[] = ["Sub A"]) => {
  const res = await api.post("/admin/categories", admin.token, { name: `Cat ${uniq()}`, subCategories: subs });
  assert.equal(res.status, 201, res.text);
  return res.json.data as { id: string; name: string; slug: string; subCategories: { id: string; name: string }[] };
};
const addDoc = async (providerId: string) => {
  const { recordDocument } = await import("../src/modules/business/business.service.js");
  return recordDocument(providerId, "Owner", "TRADE_LICENSE", { url: `https://res.cloudinary.com/x/doc-${uniq()}.pdf`, publicId: `x/${uniq()}`, bytes: 1234, fileName: "licence.pdf", mimeType: "application/pdf" });
};
/** A provider with a business profile; `verified` runs the real admin verification flow. */
const makeProvider = async (verified = true, profile: Record<string, unknown> = {}) => {
  const provider = await createAccount("PROVIDER");
  const res = await api.put("/provider/business", provider.token, { businessName: `Biz ${uniq()}`, phone: "+880 1711-000000", address: "Road 5, Dhanmondi", city: "Dhaka", ...profile });
  assert.equal(res.status, 200, res.text);
  const businessId = res.json.data.id as string;
  if (verified) {
    await addDoc(provider.account.id);
    assert.equal((await api.post(`/admin/businesses/${businessId}/verify`, admin.token, {})).status, 200);
  } else {
    leftPending.push(businessId);
  }
  return { ...provider, businessId };
};
const body = (categoryId: string, extra: Record<string, unknown> = {}) => ({ title: `Service ${uniq()}`, description: DESC, price: 50, categoryId, ...extra });
const create = async (token: string, categoryId: string, extra: Record<string, unknown> = {}) => {
  const res = await api.post("/provider/services", token, body(categoryId, extra));
  assert.equal(res.status, 201, res.text);
  return res.json.data as { id: string; status: string; [k: string]: any };
};
/** Writes a service straight to the database in any state (the API only creates drafts / pending ones). */
const seedService = async (providerId: string, categoryId: string, extra: Record<string, unknown> = {}, images = 2) => {
  const prisma = await db();
  return prisma.service.create({
    data: {
      providerId, categoryId, title: `Seed ${uniq()}`, description: DESC, price: 50, status: "PUBLISHED",
      images: { create: Array.from({ length: images }, (_, i) => ({ url: `https://res.cloudinary.com/x/${uniq()}.jpg`, publicId: `x/${uniq()}`, sortOrder: i })) },
      ...extra,
    },
  });
};
const setStatus = async (id: string, status: string) => (await db()).service.update({ where: { id }, data: { status: status as never } });
const ids = (r: { json: any }) => (r.json.data as { id: string }[]).map((x) => x.id);

test("provider create: validation, sanitizing, DRAFT for unverified, PENDING_APPROVAL for verified", { skip }, async () => {
  const cat = await makeCategory();
  const verified = await makeProvider(true);
  const unverified = await makeProvider(false);
  const customer = await createAccount("CUSTOMER");

  assert.equal((await api.post("/provider/services", undefined, body(cat.id))).status, 401);
  assert.equal((await api.post("/provider/services", customer.token, body(cat.id))).status, 403);
  for (const bad of [{ price: 0 }, { price: -5 }, { title: "ab" }, { description: "<p>x</p>" }, { duration: 2 }, { duration: 2000 }, { hack: 1 }, { categoryId: "nope" }, { highlights: [{ type: "BAD", text: "x" }] }]) {
    assert.equal((await api.post("/provider/services", verified.token, body(cat.id, bad))).status, 400, JSON.stringify(bad));
  }
  assert.equal((await api.post("/provider/services", verified.token, { title: "No category", description: DESC, price: 10 })).status, 400, "category is required");
  assert.equal((await api.post("/provider/services", verified.token, body("00000000-0000-4000-8000-000000000000"))).status, 400, "unknown category");
  assert.equal((await api.post("/provider/services", verified.token, body(cat.id, { subCategoryId: "00000000-0000-4000-8000-000000000000" }))).status, 400, "unknown sub-category");

  const ok = await api.post("/provider/services", verified.token, body(cat.id, {
    description: '<p onclick="x()">Hello <script>alert(1)</script>world, this text is long enough</p>', duration: 90, subCategoryId: cat.subCategories[0]!.id,
    highlights: [{ type: "INCLUDED", text: "Parts" }, { type: "FEATURE", text: "Warranty" }],
  }));
  assert.equal(ok.status, 201, ok.text);
  const s = ok.json.data;
  assert.equal(s.status, "PENDING_APPROVAL");
  assert.equal(s.description, "<p>Hello world, this text is long enough</p>");
  assert.equal(s.duration, 90);
  assert.equal(s.price, 50);
  assert.equal(s.category.id, cat.id);
  assert.deepEqual(s.highlights.map((h: any) => [h.type, h.text]), [["INCLUDED", "Parts"], ["FEATURE", "Warranty"]]);
  assert.equal(s.flagReason, null);
  assert.equal(s.ordersCount, 0);

  assert.equal((await create(verified.token, cat.id, { draft: true })).status, "DRAFT", "verified providers may still save a draft");
  const u = await api.post("/provider/services", unverified.token, body(cat.id));
  assert.equal(u.status, 201);
  assert.equal(u.json.data.status, "DRAFT", "unverified business → draft only");
  assert.match(u.json.message, /Verify your business/);
});

test("provider cannot use a category they switched off or that is inactive", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  assert.equal((await api.patch(`/provider/categories/${cat.id}/toggle`, p.token, { enabled: false })).status, 200);
  assert.equal((await api.post("/provider/services", p.token, body(cat.id))).status, 400);
  const inactive = await makeCategory();
  await api.patch(`/admin/categories/${inactive.id}/status`, admin.token, { status: "INACTIVE", force: true });
  assert.equal((await api.post("/provider/services", p.token, body(inactive.id))).status, 400);
});

test("submit for review: unverified → 403, draft → pending, illegal states → 409", { skip }, async () => {
  const cat = await makeCategory();
  const unverified = await makeProvider(false);
  const draft = await create(unverified.token, cat.id);
  const r = await api.post(`/provider/services/${draft.id}/submit`, unverified.token);
  assert.equal(r.status, 403);
  assert.match(r.json.message, /must be verified/);
  assert.equal((await (await db()).service.findUnique({ where: { id: draft.id } }))!.status, "DRAFT");

  // once verified, the same draft can be submitted
  await addDoc(unverified.account.id);
  await api.post(`/admin/businesses/${unverified.businessId}/verify`, admin.token, {});
  const done = await api.post(`/provider/services/${draft.id}/submit`, unverified.token);
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.data.status, "PENDING_APPROVAL");
  assert.equal((await api.post(`/provider/services/${draft.id}/submit`, unverified.token)).status, 409, "already pending");
  await setStatus(draft.id, "PUBLISHED");
  assert.equal((await api.post(`/provider/services/${draft.id}/submit`, unverified.token)).status, 409, "published");
  assert.equal((await api.post("/provider/services/not-a-uuid/submit", unverified.token)).status, 400);
});

test("IDOR: provider B cannot read, edit, submit, delete or touch images of provider A's service", { skip }, async () => {
  const cat = await makeCategory();
  const a = await makeProvider(true);
  const b = await makeProvider(true);
  const s = await create(a.token, cat.id, { draft: true });
  const base = `/provider/services/${s.id}`;

  assert.equal((await api.get(base, b.token)).status, 404);
  assert.equal((await api.patch(base, b.token, { title: "Hijacked" })).status, 404);
  assert.equal((await api.patch(`${base}/availability`, b.token, { availability: false })).status, 404);
  assert.equal((await api.post(`${base}/submit`, b.token)).status, 404);
  assert.equal((await api.del(base, b.token)).status, 404);
  assert.equal((await api.put(`${base}/images/order`, b.token, { imageIds: ["00000000-0000-4000-8000-000000000000"] })).status, 404);
  assert.equal((await api.del(`${base}/images/00000000-0000-4000-8000-000000000000`, b.token)).status, 404);
  // legacy routes are protected the same way
  assert.equal((await api.patch(`/service/update-service/${s.id}`, b.token, { title: "Hijacked" })).status, 404);
  assert.equal((await api.del(`/service/delete-service/${s.id}`, b.token)).status, 404);
  assert.equal((await api.get(`/service/service-details/${s.id}`, b.token)).status, 404, "a draft is not public, even to another provider");
  assert.equal((await api.get("/provider/services", b.token)).json.data.length, 0, "not in B's list");
  assert.equal((await db().then((p) => p.service.findUnique({ where: { id: s.id } })))!.title, s.title, "unchanged");

  // an image of A's service can never be removed through B's own service
  const mine = await create(b.token, cat.id, { draft: true });
  const { recordImages } = await import("../src/modules/service/service.service.js");
  const withImg = await recordImages(a.account.id, s.id, [{ url: "https://res.cloudinary.com/x/a.jpg", publicId: "x/a" }]);
  assert.equal((await api.del(`/provider/services/${mine.id}/images/${withImg.images[0].id}`, b.token)).status, 404);
  await assert.rejects(recordImages(b.account.id, s.id, [{ url: "https://res.cloudinary.com/x/b.jpg", publicId: "x/b" }]), /not found/i);
});

test("update rules: material edits of a PUBLISHED service go back to review, availability does not", { skip }, async () => {
  const cat = await makeCategory(["S1", "S2"]);
  const cat2 = await makeCategory();
  const p = await makeProvider(true);
  const s = await create(p.token, cat.id, { duration: 60 });
  await setStatus(s.id, "PUBLISHED");
  const url = `/provider/services/${s.id}`;
  const status = async () => (await api.get(url, p.token)).json.data.status;

  assert.equal((await api.patch(url, p.token, {})).status, 400, "empty body");
  assert.equal((await api.patch(url, p.token, { price: 0 })).status, 400);
  assert.equal((await api.patch(url, p.token, { categoryId: null })).status, 400, "category can no longer be cleared");

  // unchanged values (the edit form sends everything) and non-material fields keep it live
  assert.equal((await api.patch(url, p.token, { title: s.title, price: 50, description: s.description })).status, 200);
  assert.equal(await status(), "PUBLISHED");
  assert.equal((await api.patch(url, p.token, { duration: 120, highlights: [{ type: "FEATURE", text: "Fast" }] })).status, 200);
  assert.equal(await status(), "PUBLISHED");
  const av = await api.patch(`${url}/availability`, p.token, { availability: false });
  assert.equal(av.status, 200);
  assert.equal(av.json.data.availability, false);
  assert.equal(await status(), "PUBLISHED");
  assert.equal((await api.patch(`${url}/availability`, p.token, { availability: "yes" })).status, 400);

  for (const change of [{ title: "New title here" }, { description: "<p>Another long enough description text</p>" }, { price: 75 }, { categoryId: cat2.id }]) {
    await setStatus(s.id, "PUBLISHED");
    const r = await api.patch(url, p.token, change);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.data.status, "PENDING_APPROVAL", JSON.stringify(change));
  }
  assert.equal((await api.get(url, p.token)).json.data.subCategory, null, "switching category drops the old sub-category");

  // a pending/draft service keeps its status when edited
  assert.equal((await api.patch(url, p.token, { title: "Still pending" })).json.data.status, "PENDING_APPROVAL");

  // suspended services cannot be edited by the provider (availability and delete still work)
  await setStatus(s.id, "SUSPENDED");
  assert.equal((await api.patch(url, p.token, { title: "Nope nope" })).status, 409);
  assert.equal((await api.patch(`${url}/availability`, p.token, { availability: true })).status, 200);

  // a business that lost its verification cannot keep editing live content: back to draft
  const prisma = await db();
  const s2 = await create(p.token, cat.id);
  await setStatus(s2.id, "PUBLISHED");
  await prisma.businessProfile.update({ where: { id: p.businessId }, data: { status: "PENDING" } });
  leftPending.push(p.businessId);
  assert.equal((await api.patch(`/provider/services/${s2.id}`, p.token, { price: 99 })).json.data.status, "DRAFT");
});

test("soft delete: gone from every list, rows kept, open orders block it", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  const customer = await createAccount("CUSTOMER");
  const s = await seedService(p.account.id, cat.id);
  const withOrder = await seedService(p.account.id, cat.id);
  const prisma = await db();
  await prisma.order.create({ data: { customerId: customer.account.id, serviceId: withOrder.id, providerId: withOrder.providerId, status: "CONFIRMED" } });
  assert.equal((await api.get(`/services/${s.id}`)).status, 200);
  await api.post(`/me/favorites/${s.id}`, customer.token);

  assert.equal((await api.del(`/provider/services/${withOrder.id}`, p.token)).status, 409);
  assert.equal((await api.del(`/provider/services/${s.id}`, p.token)).status, 200);
  assert.equal((await api.del(`/provider/services/${s.id}`, p.token)).status, 404, "already deleted");
  assert.equal((await api.get(`/services/${s.id}`)).status, 404);
  assert.equal((await api.get(`/provider/services/${s.id}`, p.token)).status, 404);
  assert.equal((await api.get(`/admin/services/${s.id}`, admin.token)).status, 404);
  assert.deepEqual(ids(await api.get("/provider/services?limit=100", p.token)), [withOrder.id]);
  assert.equal((await api.get(`/service/service-details/${s.id}`, p.token)).status, 404);
  assert.equal((await api.get("/me/favorites", customer.token)).json.meta.total, 0);
  assert.notEqual(await prisma.service.findUnique({ where: { id: s.id } }), null, "row kept for history");
  assert.equal(await prisma.favorite.count({ where: { serviceId: s.id } }), 1, "favourite rows are kept");

  await prisma.order.updateMany({ where: { serviceId: withOrder.id }, data: { status: "COMPLETED" } });
  assert.equal((await api.del(`/provider/services/${withOrder.id}`, p.token)).status, 200, "finished orders do not block");
});

test("images: validation without Cloudinary, 8-image cap, reorder, remove, re-review", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  const other = await makeProvider(true);
  const s = await create(p.token, cat.id);
  const url = `${server.url}/api/v1/provider/services/${s.id}/images`;
  const upload = async (token: string, files: number, type = "image/png", target = url) => {
    const form = new FormData();
    for (let i = 0; i < files; i++) form.append("images", new Blob([Buffer.from("fake")], { type }), `f${i}.png`);
    const res = await fetch(target, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
    return { status: res.status, json: await res.json().catch(() => null) };
  };

  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  assert.equal((await upload(other.token, 1)).status, 404, "not the owner");
  assert.equal((await upload(p.token, 0)).status, 400, "no file");
  assert.equal((await upload(p.token, 1, "application/pdf")).status, 400, "wrong type");
  assert.equal((await upload(p.token, 9)).status, 400, "more than 8 files in one request");
  const noCloud = await upload(p.token, 2);
  assert.equal(noCloud.status, 503, "Cloudinary is not configured in tests");
  assert.match(noCloud.json.message, /not set up/);
  assert.equal((await api.get(`/provider/services/${s.id}`, p.token)).json.data.images.length, 0, "nothing stored");

  // DB half of the upload
  const { recordImages } = await import("../src/modules/service/service.service.js");
  const files = (n: number, tag = uniq()) => Array.from({ length: n }, (_, i) => ({ url: `https://res.cloudinary.com/x/${tag}-${i}.jpg`, publicId: `x/${tag}-${i}` }));
  let dto = await recordImages(p.account.id, s.id, files(3));
  assert.deepEqual(dto.images.map((i) => i.sortOrder), [0, 1, 2]);
  dto = await recordImages(p.account.id, s.id, files(5));
  assert.equal(dto.images.length, 8);
  await assert.rejects(recordImages(p.account.id, s.id, files(1)), /at most 8/);
  assert.equal((await upload(p.token, 1)).status, 400, "cap reached → 400 before the 503");

  // reorder
  const order = dto.images.map((i) => i.id).reverse();
  const re = await api.put(`/provider/services/${s.id}/images/order`, p.token, { imageIds: order });
  assert.equal(re.status, 200, re.text);
  assert.deepEqual(re.json.data.images.map((i: any) => i.id), order);
  assert.equal((await api.put(`/provider/services/${s.id}/images/order`, p.token, { imageIds: order.slice(1) })).status, 400, "must list every image");
  assert.equal((await api.put(`/provider/services/${s.id}/images/order`, p.token, { imageIds: [...order.slice(1), order[1]] })).status, 400, "no duplicates");
  assert.equal((await api.put(`/provider/services/${s.id}/images/order`, p.token, { imageIds: [] })).status, 400);

  // removing an image of a published service sends it back to review; reordering does not
  await setStatus(s.id, "PUBLISHED");
  await api.put(`/provider/services/${s.id}/images/order`, p.token, { imageIds: [...order].reverse() });
  assert.equal((await api.get(`/provider/services/${s.id}`, p.token)).json.data.status, "PUBLISHED");
  const gone = await api.del(`/provider/services/${s.id}/images/${order[0]}`, p.token);
  assert.equal(gone.status, 200);
  assert.equal(gone.json.data.images.length, 7);
  assert.equal(gone.json.data.status, "PENDING_APPROVAL");
  assert.equal((await api.del(`/provider/services/${s.id}/images/${order[0]}`, p.token)).status, 404, "already removed");
  assert.equal((await api.del(`/provider/services/${s.id}/images/bad`, p.token)).status, 400);

  await setStatus(s.id, "PUBLISHED");
  assert.equal((await recordImages(p.account.id, s.id, files(1))).status, "PENDING_APPROVAL", "a new image needs review too");
});

test("public catalogue: only PUBLISHED services of VERIFIED, non-suspended businesses", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  const unverified = await makeProvider(false);
  const live = await seedService(p.account.id, cat.id);
  const hidden = await Promise.all(["DRAFT", "PENDING_APPROVAL", "SUSPENDED"].map((status) => seedService(p.account.id, cat.id, { status })));
  const deleted = await seedService(p.account.id, cat.id, { deletedAt: new Date() });
  const unv = await seedService(unverified.account.id, cat.id);

  const list = await api.get(`/services?categoryId=${cat.id}`);
  assert.equal(list.status, 200);
  assert.deepEqual(ids(list), [live.id]);
  for (const s of [...hidden, deleted, unv]) assert.equal((await api.get(`/services/${s.id}`)).status, 404, s.status);
  assert.equal((await api.get(`/services/${live.id}`)).status, 200);
  assert.equal((await api.get("/services/not-a-uuid")).status, 400);
  assert.equal((await api.get("/service/all-services")).json.data.some((s: any) => hidden.some((h) => h.id === s.id)), false, "legacy list does not leak drafts");

  // verified=false also lists businesses that are merely unverified (but never suspended ones)
  assert.deepEqual(ids(await api.get(`/services?categoryId=${cat.id}&verified=false&sort=newest`)).sort(), [live.id, unv.id].sort());

  // suspending the business hides everything (query-level), reactivating brings it back
  const prisma = await db();
  assert.equal((await api.post(`/admin/businesses/${p.businessId}/suspend`, admin.token, { note: "Fraud checks" })).status, 200);
  assert.deepEqual(ids(await api.get(`/services?categoryId=${cat.id}&verified=false`)), [unv.id]);
  assert.equal((await api.get(`/services/${live.id}`)).status, 404);
  assert.equal((await prisma.service.findUnique({ where: { id: live.id } }))!.status, "PUBLISHED", "rows are not mutated");
  assert.equal((await api.post(`/admin/businesses/${p.businessId}/reactivate`, admin.token, {})).status, 200);
  assert.deepEqual(ids(await api.get(`/services?categoryId=${cat.id}`)), [live.id]);

  // an inactive owner account hides its services too
  await prisma.account.update({ where: { id: p.account.id }, data: { status: "INACTIVE" } });
  assert.equal((await api.get(`/services/${live.id}`)).status, 404);
});

test("public search: filters, sorting, pagination, validation", { skip }, async () => {
  const cat = await makeCategory(["Sub One", "Sub Two"]);
  const tag = uniq();
  const p1 = await makeProvider(true, { businessName: `Alpha ${tag} Cooling`, city: "Sylhet", serviceAreas: ["Zindabazar"] });
  const p2 = await makeProvider(true, { businessName: `Beta ${tag} Works`, city: "Dhaka", serviceAreas: ["Banani", "Gulshan"] });
  const mk = (provider: typeof p1, title: string, extra: Record<string, unknown>) => seedService(provider.account.id, cat.id, { title, ...extra });
  const cheap = await mk(p1, `Cheap ${tag}`, { price: 10, duration: 30, ratingAvg: 3.5, ratingCount: 2, subCategoryId: cat.subCategories[0]!.id, availability: true });
  const mid = await mk(p1, `Middle ${tag}`, { price: 50, duration: 90, ratingAvg: 4.6, ratingCount: 10, description: "<p>Fixes the compressor noise issue properly</p>", availability: false });
  const pricey = await mk(p2, `Pricey ${tag}`, { price: 200, duration: 300, ratingAvg: 4.1, ratingCount: 5, subCategoryId: cat.subCategories[1]!.id });
  const Q = `/services?categoryId=${cat.id}`;
  const got = async (qs: string) => ids(await api.get(`${Q}${qs}`));

  assert.deepEqual((await got("&sort=price_asc")), [cheap.id, mid.id, pricey.id]);
  assert.deepEqual((await got("&sort=price_desc")), [pricey.id, mid.id, cheap.id]);
  assert.deepEqual((await got("&sort=newest")), [pricey.id, mid.id, cheap.id]);
  assert.deepEqual((await got("&sort=rating")), [mid.id, pricey.id, cheap.id]);
  assert.deepEqual((await got("&sort=popular")), [mid.id, pricey.id, cheap.id], "popular = most reviews first");
  assert.deepEqual((await got("")), [mid.id, pricey.id, cheap.id], "popular is the default");

  assert.deepEqual((await got(`&search=${tag}`)).length, 3);
  assert.deepEqual((await got("&search=COMPRESSOR")), [mid.id], "description search, case-insensitive");
  assert.deepEqual((await got(`&search=Alpha ${tag}`)).sort(), [cheap.id, mid.id].sort(), "business name search");
  assert.deepEqual((await got("&search=zzzznothing")), []);
  assert.deepEqual((await got("&minPrice=20&maxPrice=100")), [mid.id]);
  assert.deepEqual((await got("&minPrice=100")), [pricey.id]);
  assert.deepEqual((await got("&rating=4")).sort(), [mid.id, pricey.id].sort());
  assert.deepEqual((await got("&rating=4.5")), [mid.id]);
  assert.deepEqual((await got("&duration=quick")), [cheap.id]);
  assert.deepEqual((await got("&duration=standard")), [mid.id]);
  assert.deepEqual((await got("&duration=long")), [pricey.id]);
  assert.deepEqual((await got("&available=true")).sort(), [cheap.id, pricey.id].sort());
  assert.deepEqual((await got(`&subCategoryId=${cat.subCategories[1]!.id}`)), [pricey.id]);
  assert.deepEqual((await got("&area=sylhet")).sort(), [cheap.id, mid.id].sort(), "business city, case-insensitive");
  assert.deepEqual((await got("&area=Gulshan")), [pricey.id], "service area");
  assert.deepEqual((await got("&area=gulshan,zindabazar")).length, 3, "several areas");
  assert.deepEqual((await got("&area=Rajshahi")), []);
  assert.deepEqual((await got(`&providerId=${p2.businessId}`)), [pricey.id], "by business id");
  assert.deepEqual((await got(`&providerId=${p2.account.id}`)), [pricey.id], "by account id");
  assert.deepEqual(ids(await api.get(`/services?category=${cat.slug}&sort=price_asc`)), [cheap.id, mid.id, pricey.id], "category slug");

  const page1 = await api.get(`${Q}&limit=2&page=1&sort=price_asc`);
  assert.equal(page1.json.data.length, 2);
  assert.equal(page1.json.meta.total, 3);
  assert.equal(page1.json.meta.totalPages, 2);
  assert.equal((await api.get(`${Q}&limit=2&page=2&sort=price_asc`)).json.data[0].id, pricey.id);
  assert.equal(page1.json.meta.categoryCounts[cat.id], 3);
  assert.equal((await api.get(`${Q}&rating=4.5`)).json.meta.categoryCounts[cat.id], 1, "counts follow the other filters");

  const item = (await api.get(`${Q}&sort=price_asc`)).json.data[0];
  assert.equal(item.id, cheap.id);
  assert.equal(item.price, 10);
  assert.equal(typeof item.image, "string");
  assert.equal(item.category.id, cat.id);
  assert.equal(item.subCategory.name, "Sub One");
  assert.deepEqual(Object.keys(item.provider).sort(), ["businessId", "city", "id", "logoUrl", "name", "ratingAvg", "ratingCount", "verified"]);
  assert.equal(item.provider.verified, true);
  assert.equal(item.provider.name, `Alpha ${tag} Cooling`);
  assert.equal(item.flagReason, undefined);
  assert.equal(item.status, undefined);

  for (const bad of ["&sort=bogus", "&minPrice=abc", "&minPrice=50&maxPrice=10", "&rating=9", "&duration=forever", "&limit=0", "&page=-1", "&hack=1", "&verified=maybe", "&categoryId=nope", "&available=1"]) {
    assert.equal((await api.get(`/services?${bad.slice(1)}`)).status, 400, bad);
  }
});

test("service detail: gallery, highlights, provider card, related, no private data", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true, { description: "<p>We are great</p>" });
  const s = await seedService(p.account.id, cat.id, { duration: 60, flagReason: "<p>secret reason</p>", flagType: "CHANGES_REQUESTED", highlights: { create: [{ type: "INCLUDED", text: "Parts", sortOrder: 0 }, { type: "EXCLUDED", text: "Paint", sortOrder: 1 }] } });
  const other = await seedService(p.account.id, cat.id);
  const elsewhere = await seedService(p.account.id, (await makeCategory()).id);
  await seedService(p.account.id, cat.id, { status: "DRAFT" });
  const prisma = await db();
  await prisma.moderationNote.create({ data: { serviceId: s.id, authorName: "Admin", note: "<p>internal</p>", action: "note" } });

  const res = await api.get(`/services/${s.id}`);
  assert.equal(res.status, 200);
  const d = res.json.data;
  assert.equal(d.images.length, 2);
  assert.deepEqual(d.highlights.map((h: any) => h.type), ["INCLUDED", "EXCLUDED"]);
  assert.equal(d.providerCard.description, "<p>We are great</p>");
  assert.equal(d.providerCard.businessId, p.businessId);
  assert.equal(d.providerCard.verified, true);
  assert.equal(d.providerCard.servicesCount >= 3, true);
  assert.deepEqual(d.related.map((r: any) => r.id), [other.id], "same category, published, not itself");
  assert.equal(d.related.some((r: any) => r.id === elsewhere.id), false);
  const text = res.text;
  assert.equal(text.includes("secret reason"), false, "flag reason is for the owner only");
  assert.equal(text.includes("internal"), false, "moderation notes never leave the admin API");
  assert.equal(d.flagReason, undefined);
  assert.equal(d.status, undefined);
  assert.equal(d.notes, undefined);
});

test("derived ordersCount and legacy-compatible provider endpoints", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  const customer = await createAccount("CUSTOMER");

  const created = await api.post("/service/create-service", p.token, { title: "Legacy create", description: "A long enough description", price: 42, availability: true, categoryId: cat.id });
  assert.equal(created.status, 201, created.text);
  const l = created.json.data;
  for (const key of ["id", "title", "description", "price", "availability", "providerId", "categoryId", "subCategoryId", "createAt", "updatedAt"]) assert.ok(key in l, `legacy field ${key}`);
  assert.equal(l.status, "PENDING_APPROVAL");
  assert.equal(l.providerId, p.account.id);

  const mine = await api.get("/service/my-services", p.token);
  assert.equal(mine.status, 200);
  assert.ok(Array.isArray(mine.json.data));
  assert.equal(mine.json.data[0].id, l.id, "newest first");

  const own = await api.get(`/service/service-details/${l.id}`, p.token);
  assert.equal(own.status, 200, "the owner can open their pending service");
  assert.equal(own.json.data.status, "PENDING_APPROVAL");
  assert.equal((await api.get(`/service/service-details/${l.id}`)).status, 404, "anonymous callers only get public services");
  assert.equal((await api.get(`/service/service-details/${l.id}`, "garbage-token")).status, 404, "a bad token is just anonymous here");

  const upd = await api.patch(`/service/update-service/${l.id}`, p.token, { duration: 45, highlights: [{ type: "FEATURE", text: "New field is not dropped" }] });
  assert.equal(upd.status, 200, upd.text);
  assert.equal(upd.json.data.duration, 45);
  assert.equal(upd.json.data.highlights[0].text, "New field is not dropped");

  await setStatus(l.id, "PUBLISHED");
  const all = await api.get(`/service/all-services?search=Legacy create&minPrice=10&maxPrice=100&availability=true`);
  assert.equal(all.status, 200);
  assert.equal(all.json.data.some((s: any) => s.id === l.id && s.description && s.createAt), true);
  assert.equal((await api.get("/service/all-services?minPrice=abc")).status, 400);

  const prisma = await db();
  await prisma.order.createMany({ data: [{ customerId: customer.account.id, serviceId: l.id, providerId: l.providerId }, { customerId: customer.account.id, serviceId: l.id, providerId: l.providerId }] });
  assert.equal((await api.get(`/provider/services/${l.id}`, p.token)).json.data.ordersCount, 2);
  assert.equal((await api.get(`/services/${l.id}`)).json.data.ordersCount, 2);

  assert.equal((await api.del(`/service/delete-service/${l.id}`, p.token)).status, 409, "pending orders block deletion");
});

test("provider list: pagination, status filter, counts", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  for (let i = 0; i < 3; i++) await create(p.token, cat.id, i === 0 ? { draft: true } : {});
  assert.equal((await api.get("/provider/services", undefined)).status, 401);
  const all = await api.get("/provider/services?limit=2", p.token);
  assert.equal(all.json.data.length, 2);
  assert.equal(all.json.meta.total, 3);
  assert.deepEqual(all.json.meta.counts, { DRAFT: 1, PENDING_APPROVAL: 2 });
  assert.equal((await api.get("/provider/services?status=DRAFT", p.token)).json.meta.total, 1);
  assert.equal((await api.get("/provider/services?status=NOPE", p.token)).status, 400);
  assert.equal((await api.get("/provider/services?search=zzzz", p.token)).json.meta.total, 0);
});

test("favorites: customers only, idempotent, paginated, hidden (not deleted) when the service goes private", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  const customer = await createAccount("CUSTOMER");
  const other = await createAccount("CUSTOMER");
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => seedService(p.account.id, cat.id)));
  const draft = await seedService(p.account.id, cat.id, { status: "DRAFT" });

  assert.equal((await api.get("/me/favorites")).status, 401);
  assert.equal((await api.post(`/me/favorites/${a!.id}`, p.token)).status, 403, "providers cannot favourite");
  assert.equal((await api.post("/me/favorites/not-a-uuid", customer.token)).status, 400);
  assert.equal((await api.post(`/me/favorites/${draft.id}`, customer.token)).status, 404, "only public services");
  assert.equal((await api.post("/me/favorites/00000000-0000-4000-8000-000000000000", customer.token)).status, 404);

  const first = await api.post(`/me/favorites/${a!.id}`, customer.token);
  assert.equal(first.status, 201);
  assert.deepEqual(first.json.data, { serviceId: a!.id, favorited: true, created: true });
  const again = await api.post(`/me/favorites/${a!.id}`, customer.token);
  assert.equal(again.status, 200, "idempotent");
  assert.equal(again.json.data.created, false);
  await Promise.all([api.post(`/me/favorites/${b!.id}`, customer.token), api.post(`/me/favorites/${b!.id}`, customer.token), api.post(`/me/favorites/${c!.id}`, customer.token)]);
  await api.post(`/me/favorites/${a!.id}`, other.token);

  const prisma = await db();
  assert.equal(await prisma.favorite.count({ where: { customerId: customer.account.id } }), 3, "no duplicates even with parallel requests");
  const list = await api.get("/me/favorites?limit=2", customer.token);
  assert.equal(list.json.data.length, 2);
  assert.equal(list.json.meta.total, 3);
  assert.equal(list.json.meta.totalPages, 2);
  assert.ok(list.json.data[0].favoritedAt);
  assert.equal(list.json.data[0].provider.verified, true);
  assert.equal((await api.get("/me/favorites?limit=0", customer.token)).status, 400);
  assert.equal((await api.get("/me/favorites?x=1", customer.token)).status, 400);
  assert.equal((await api.get("/me/favorites/ids", customer.token)).json.data.length, 3);

  await setStatus(a!.id, "SUSPENDED");
  assert.deepEqual((await api.get("/me/favorites?limit=10", customer.token)).json.data.map((x: any) => x.id).sort(), [b!.id, c!.id].sort(), "hidden while private");
  assert.equal(await prisma.favorite.count({ where: { customerId: customer.account.id, serviceId: a!.id } }), 1, "row kept");
  await setStatus(a!.id, "PUBLISHED");
  assert.equal((await api.get("/me/favorites", customer.token)).json.meta.total, 3, "back when public again");

  assert.equal((await api.del(`/me/favorites/${a!.id}`, customer.token)).status, 200);
  const gone = await api.del(`/me/favorites/${a!.id}`, customer.token);
  assert.equal(gone.status, 200, "removing twice is fine");
  assert.equal(gone.json.data.favorited, false);
  assert.equal((await api.get("/me/favorites", customer.token)).json.meta.total, 2);
  assert.equal((await api.get("/me/favorites", other.token)).json.meta.total, 1, "other customers are unaffected");
});

test("admin access control: view / approve / edit permissions", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  const s = await create(p.token, cat.id);
  const moderator = await createAdmin("moderator"); // Services: view/create/edit/approve
  const support = await createAdmin("support");     // no Services permission
  const customer = await createAccount("CUSTOMER");

  for (const path of ["/admin/services", `/admin/services/${s.id}`, `/admin/services/${s.id}/notes`, "/admin/moderation/queue"]) {
    assert.equal((await api.get(path)).status, 401, path);
    assert.equal((await api.get(path, customer.token)).status, 403, path);
    assert.equal((await api.get(path, p.token)).status, 403, path);
    assert.equal((await api.get(path, support.token)).status, 403, path);
    assert.equal((await api.get(path, moderator.token)).status, 200, path);
  }
  for (const action of ["approve", "reject", "request-changes", "suspend", "unpublish", "reinstate", "feature"]) {
    assert.equal((await api.post(`/admin/services/${s.id}/${action}`, p.token, { reason: "x y z" })).status, 403, action);
    assert.equal((await api.post(`/admin/services/${s.id}/${action}`, support.token, { reason: "x y z" })).status, 403, action);
    assert.equal((await api.post(`/admin/services/${s.id}/${action}`)).status, 401, action);
  }
  assert.equal((await api.post(`/admin/services/${s.id}/notes`, support.token, { note: "hi" })).status, 403);
  assert.equal((await api.post(`/admin/services/${s.id}/approve`, moderator.token, {})).status, 200, "moderators can approve");
  assert.equal((await api.get("/admin/services/not-a-uuid", admin.token)).status, 400);
  assert.equal((await api.get("/admin/services/00000000-0000-4000-8000-000000000000", admin.token)).status, 404);
});

test("moderation state machine: every legal move works, every illegal one is a 409", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  const { TRANSITIONS } = await import("../src/modules/service/service.admin.service.js");
  const STATUSES = ["DRAFT", "PENDING_APPROVAL", "PUBLISHED", "SUSPENDED"];
  const ACTIONS = { approve: "approve", request_changes: "request-changes", reject: "reject", suspend: "suspend", unpublish: "unpublish", reinstate: "reinstate" } as const;

  for (const [key, path] of Object.entries(ACTIONS)) {
    const rule = TRANSITIONS[key as keyof typeof TRANSITIONS];
    for (const status of STATUSES) {
      const s = await seedService(p.account.id, cat.id, { status });
      const res = await api.post(`/admin/services/${s.id}/${path}`, admin.token, { reason: "<p>Because reasons</p>" });
      if (rule.from.includes(status as never)) {
        assert.equal(res.status, 200, `${path} from ${status}: ${res.text}`);
        assert.equal(res.json.data.status, rule.to, `${path} from ${status}`);
      } else {
        assert.equal(res.status, 409, `${path} from ${status} must be illegal`);
        assert.equal((await db().then((d) => d.service.findUnique({ where: { id: s.id } })))!.status, status, "state untouched");
      }
    }
  }
  // feature only works on PUBLISHED services
  for (const status of STATUSES) {
    const s = await seedService(p.account.id, cat.id, { status });
    assert.equal((await api.post(`/admin/services/${s.id}/feature`, admin.token, {})).status, status === "PUBLISHED" ? 200 : 409, `feature ${status}`);
  }
});

test("moderation decisions: reasons, flags, notes, audit trail, visibility", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  const s = await create(p.token, cat.id);
  const url = `/admin/services/${s.id}`;

  // reasons: required for reject / request-changes / suspend
  for (const action of ["reject", "request-changes"]) {
    assert.equal((await api.post(`${url}/${action}`, admin.token, {})).status, 400, `${action} needs a reason`);
    assert.equal((await api.post(`${url}/${action}`, admin.token, { reason: "<p> </p>" })).status, 400, `${action}: blank html`);
    assert.equal((await api.post(`${url}/${action}`, admin.token, { reason: "ok reason", extra: 1 })).status, 400);
  }
  assert.equal((await db().then((d) => d.service.findUnique({ where: { id: s.id } })))!.status, "PENDING_APPROVAL", "failed attempts change nothing");

  // request changes → DRAFT with a flag the owner can see
  const rc = await api.post(`${url}/request-changes`, admin.token, { reason: '<p onclick="x()">Add <b>better</b> photos</p><script>1</script>' });
  assert.equal(rc.status, 200, rc.text);
  assert.equal(rc.json.data.status, "DRAFT");
  assert.equal(rc.json.data.flagType, "CHANGES_REQUESTED");
  assert.equal(rc.json.data.flagReason, "<p>Add <b>better</b> photos</p>");
  const own = (await api.get(`/provider/services/${s.id}`, p.token)).json.data;
  assert.equal(own.flagReason, "<p>Add <b>better</b> photos</p>", "the owner sees the reason");
  assert.equal(own.notes, undefined, "but never the moderation notes");
  assert.equal((await api.get(`/services/${s.id}`)).status, 404);

  // the provider fixes it and resubmits → the banner is cleared
  const again = await api.post(`/provider/services/${s.id}/submit`, p.token);
  assert.equal(again.json.data.status, "PENDING_APPROVAL");
  assert.equal(again.json.data.flagReason, null);

  const rej = await api.post(`${url}/reject`, admin.token, { reason: "Not a real service" });
  assert.equal(rej.json.data.flagType, "REJECTED");
  await api.post(`/provider/services/${s.id}/submit`, p.token);

  // approve → public
  const app = await api.post(`${url}/approve`, admin.token, {});
  assert.equal(app.status, 200);
  assert.equal(app.json.data.status, "PUBLISHED");
  assert.equal(app.json.data.flagReason, null);
  assert.equal((await api.get(`/services/${s.id}`)).status, 200);

  // feature toggles (and an explicit value is honoured)
  assert.equal((await api.post(`${url}/feature`, admin.token, {})).json.data.isFeatured, true);
  assert.equal((await api.post(`${url}/feature`, admin.token, {})).json.data.isFeatured, false);
  assert.equal((await api.post(`${url}/feature`, admin.token, { featured: true })).json.data.isFeatured, true);
  assert.equal((await api.post(`${url}/feature`, admin.token, { featured: true })).json.data.isFeatured, true, "idempotent when explicit");
  assert.equal((await api.post(`${url}/feature`, admin.token, { featured: "x" })).status, 400);

  // suspend → hidden, un-featured, reason visible to the owner; reinstate brings it back
  assert.equal((await api.post(`${url}/suspend`, admin.token, {})).status, 400);
  const sus = await api.post(`${url}/suspend`, admin.token, { reason: "<p>Customer complaints</p>" });
  assert.equal(sus.json.data.status, "SUSPENDED");
  assert.equal(sus.json.data.isFeatured, false, "suspending removes the feature flag");
  assert.equal((await api.get(`/services/${s.id}`)).status, 404);
  assert.equal((await api.get(`/provider/services/${s.id}`, p.token)).json.data.flagReason, "<p>Customer complaints</p>");
  assert.equal((await api.post(`${url}/reinstate`, admin.token, {})).json.data.status, "PUBLISHED");
  assert.equal((await api.get(`/services/${s.id}`)).status, 200);
  const unp = await api.post(`${url}/unpublish`, admin.token, { reason: "Seasonal" });
  assert.equal(unp.json.data.status, "DRAFT");
  assert.equal(unp.json.data.flagType, "UNPUBLISHED");
  assert.equal((await api.post(`${url}/unpublish`, admin.token, {})).status, 409);

  // every decision left a moderation note and an audit entry with before/after
  const detail = (await api.get(url, admin.token)).json.data;
  const actions = detail.notes.map((n: any) => n.action).reverse();
  assert.deepEqual(actions, ["request_changes", "reject", "approve", "feature", "unfeature", "feature", "feature", "suspend", "reinstate", "unpublish"]);
  assert.equal(detail.notes.find((n: any) => n.action === "suspend").note, "<p>Customer complaints</p>");
  assert.equal(detail.notes[0].authorName, admin.account.name);
  const audit = await api.get(`/admin/audit-logs?entityId=${s.id}&limit=50`, admin.token);
  assert.equal(audit.status, 200, audit.text);
  const rows = audit.json.data as any[];
  assert.equal(rows.every((r) => r.category === "SERVICE" && r.entityType === "Service"), true);
  const full = async (action: string) => (await api.get(`/admin/audit-logs/${rows.find((r) => r.action === action).id}`, admin.token)).json.data;
  const approved = await full("service.approved");
  assert.equal(approved.before.status, "PENDING_APPROVAL");
  assert.equal(approved.after.status, "PUBLISHED");
  const suspended = await full("service.suspended");
  assert.deepEqual([suspended.before.status, suspended.after.status], ["PUBLISHED", "SUSPENDED"]);
  assert.equal(suspended.metadata.reason, "<p>Customer complaints</p>");
  assert.ok(rows.find((r) => r.action === "service.featured"));
  assert.equal(rows.length, 10, "one audit row per mutation, none for failed attempts");
});

test("approve needs a verified business", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  const s = await create(p.token, cat.id);
  await (await db()).businessProfile.update({ where: { id: p.businessId }, data: { status: "SUSPENDED" } });
  const res = await api.post(`/admin/services/${s.id}/approve`, admin.token, {});
  assert.equal(res.status, 409);
  assert.match(res.json.message, /not verified/);
});

test("moderation notes: add, list, sanitize, validate", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  const s = await create(p.token, cat.id);
  const url = `/admin/services/${s.id}/notes`;
  assert.deepEqual((await api.get(url, admin.token)).json.data, []);
  assert.equal((await api.post(url, admin.token, {})).status, 400);
  assert.equal((await api.post(url, admin.token, { note: "<p></p>" })).status, 400);
  const n = await api.post(url, admin.token, { note: '<p onmouseover="x()">Call the provider</p><iframe src="x"></iframe>' });
  assert.equal(n.status, 201, n.text);
  assert.equal(n.json.data.note, "<p>Call the provider</p>");
  assert.equal(n.json.data.action, "note");
  await api.post(url, admin.token, { note: "second" });
  const list = (await api.get(url, admin.token)).json.data;
  assert.equal(list.length, 2);
  assert.equal(list[0].note, "second", "newest first");
  assert.equal((await api.get("/admin/services/00000000-0000-4000-8000-000000000000/notes", admin.token)).status, 404);
  assert.equal((await api.get(`/admin/audit-logs?action=service.note&entityId=${s.id}`, admin.token)).json.meta.total, 2);
  // never visible to the provider
  assert.equal(JSON.stringify((await api.get(`/provider/services/${s.id}`, p.token)).json).includes("Call the provider"), false);
});

test("admin services list: filters, search, sort, pagination, counts; detail has everything", { skip }, async () => {
  const cat = await makeCategory();
  const tag = uniq();
  const p1 = await makeProvider(true, { businessName: `Gamma ${tag}` });
  const p2 = await makeProvider(true);
  const a = await seedService(p1.account.id, cat.id, { title: `Aaa ${tag}`, price: 30, status: "PUBLISHED", isFeatured: true });
  const b = await seedService(p1.account.id, cat.id, { title: `Bbb ${tag}`, price: 10, status: "PENDING_APPROVAL" });
  const c = await seedService(p2.account.id, cat.id, { title: `Ccc ${tag}`, price: 20, status: "SUSPENDED", flagType: "SUSPENDED", flagReason: "<p>bad</p>" });
  const Q = `/admin/services?categoryId=${cat.id}`;
  const g = async (qs = "") => api.get(`${Q}${qs}`, admin.token);

  const all = await g("&sortBy=title&sortOrder=asc");
  assert.equal(all.status, 200);
  assert.deepEqual(ids(all), [a.id, b.id, c.id]);
  assert.ok(all.json.meta.counts.PUBLISHED >= 1 && all.json.meta.counts.SUSPENDED >= 1, "status counts for the tabs");
  assert.deepEqual(ids(await g("&sortBy=price&sortOrder=asc")), [b.id, c.id, a.id]);
  assert.deepEqual(ids(await g("&status=PENDING_APPROVAL")), [b.id]);
  assert.deepEqual(ids(await g(`&providerId=${p2.account.id}`)), [c.id]);
  assert.deepEqual(ids(await g(`&businessId=${p1.businessId}&sortBy=title&sortOrder=asc`)), [a.id, b.id]);
  assert.deepEqual(ids(await g("&flagged=true")), [c.id]);
  assert.deepEqual(ids(await g("&featured=true")), [a.id]);
  assert.deepEqual(ids(await g(`&search=gamma ${tag}&sortBy=title&sortOrder=asc`)), [a.id, b.id], "business name search");
  assert.deepEqual(ids(await g(`&search=ccc`)), [c.id], "title search");
  const pg = await g("&limit=2&page=2&sortBy=title&sortOrder=asc");
  assert.deepEqual([ids(pg).length, pg.json.meta.total, pg.json.meta.totalPages], [1, 3, 2]);
  for (const bad of ["&status=NOPE", "&sortBy=hack", "&limit=0", "&flagged=maybe", "&x=1", "&providerId=bad"]) assert.equal((await g(bad)).status, 400, bad);

  const row = all.json.data[0];
  assert.equal(row.provider.businessName, `Gamma ${tag}`);
  assert.equal(row.provider.businessStatus, "VERIFIED");
  assert.equal(row.imagesCount, 2);

  const customer = await createAccount("CUSTOMER");
  await (await db()).order.create({ data: { customerId: customer.account.id, serviceId: c.id, providerId: c.providerId } });
  const d = (await api.get(`/admin/services/${c.id}`, admin.token)).json.data;
  assert.equal(d.flagReason, "<p>bad</p>");
  assert.equal(d.ordersCount, 1);
  assert.equal(d.images.length, 2);
  assert.equal(d.provider.email, p2.account.email);
  assert.deepEqual(d.notes, []);
  assert.ok(Array.isArray(d.checks));
});

test("moderation queue: pending services with automatic checks", { skip }, async () => {
  // The queue is oldest-first and the shared test DB keeps growing: park leftovers from earlier runs so this test only sees its own rows.
  const { prisma } = await import("../src/config/prisma.js");
  await prisma.service.updateMany({ where: { status: "PENDING_APPROVAL" }, data: { status: "DRAFT" } });
  const cat = await makeCategory();
  const p = await makeProvider(true);
  const rival = await makeProvider(true);
  // three published peers (price ≈ 100) so the category median is 100
  for (const price of [90, 100, 110]) await seedService(rival.account.id, cat.id, { price });

  const clean = await seedService(p.account.id, cat.id, { status: "PENDING_APPROVAL", title: `Unique plumbing ${uniq()}`, price: 100, submittedAt: new Date(Date.now() - 3000) });
  const dear = await seedService(p.account.id, cat.id, { status: "PENDING_APPROVAL", title: `Gold plated taps ${uniq()}`, price: 500, submittedAt: new Date(Date.now() - 2000) });
  const cheap = await seedService(p.account.id, cat.id, { status: "PENDING_APPROVAL", title: `Bargain valve ${uniq()}`, price: 10, submittedAt: new Date(Date.now() - 1000) });
  const dupTitle = `Kitchen sink repair ${uniq()}`;
  await seedService(p.account.id, cat.id, { title: dupTitle, status: "PUBLISHED" });
  const dup = await seedService(p.account.id, cat.id, { status: "PENDING_APPROVAL", title: dupTitle.toUpperCase(), price: 100, submittedAt: new Date() });
  const thin = await seedService(p.account.id, cat.id, { status: "PENDING_APPROVAL", title: `Thin listing ${uniq()}`, price: 100, description: "<p>Too short</p>", submittedAt: new Date() }, 1);
  const bare = await seedService(p.account.id, cat.id, { status: "PENDING_APPROVAL", title: `No pictures ${uniq()}`, price: 100, submittedAt: new Date() }, 0);

  const q = await api.get("/admin/moderation/queue?limit=100", admin.token);
  assert.equal(q.status, 200, q.text);
  const byId = Object.fromEntries((q.json.data as any[]).map((x) => [x.id, x]));
  const keys = (id: string) => byId[id].checks.map((c: any) => c.key).sort();
  assert.deepEqual(keys(clean.id), [], "clean service has no flags");
  assert.equal(byId[clean.id].flagged, false);
  assert.deepEqual(keys(dear.id), ["price"]);
  assert.match(byId[dear.id].checks[0].label, /Price outlier/);
  assert.deepEqual(keys(cheap.id), ["price"], "too cheap is an outlier as well");
  assert.deepEqual(keys(dup.id), ["duplicate"], "duplicate title of the same provider in the same category, case-insensitive");
  assert.deepEqual(keys(thin.id), ["description", "images"]);
  assert.deepEqual(keys(bare.id), ["images"]);
  assert.equal(byId[bare.id].checks[0].label, "No images uploaded");
  assert.equal(byId[dear.id].flagged, true);
  assert.ok(byId[dear.id].description && byId[dear.id].images.length === 2 && byId[dear.id].provider.businessName, "reviewers get everything they need in one call");
  assert.equal(q.json.data.some((x: any) => x.status !== "PENDING_APPROVAL"), false);
  assert.ok(q.json.meta.counts.pending >= 6);

  // oldest submission first
  const order = (q.json.data as any[]).map((x) => x.id);
  assert.ok(order.indexOf(clean.id) < order.indexOf(dear.id) && order.indexOf(dear.id) < order.indexOf(cheap.id));

  // flagged-only mode (paged in memory after the checks)
  const flagged = await api.get("/admin/moderation/queue?flagged=true&limit=100", admin.token);
  assert.equal(flagged.json.data.every((x: any) => x.flagged), true);
  assert.equal(flagged.json.data.some((x: any) => x.id === clean.id), false);
  assert.equal(flagged.json.data.some((x: any) => x.id === dear.id), true);
  assert.equal(flagged.json.meta.total, flagged.json.data.length);

  // reported tab = suspended services with the reason
  const sus = await seedService(p.account.id, cat.id, { status: "SUSPENDED", flagType: "SUSPENDED", flagReason: "<p>Reported</p>" });
  const rep = await api.get("/admin/moderation/queue?tab=reported&limit=100", admin.token);
  assert.equal(rep.json.data.some((x: any) => x.id === sus.id && x.flagReason === "<p>Reported</p>"), true);
  assert.equal(rep.json.data.every((x: any) => x.status === "SUSPENDED"), true);
  assert.equal(rep.json.data.some((x: any) => x.id === clean.id), false);

  const page = await api.get("/admin/moderation/queue?limit=2&page=2", admin.token);
  assert.equal(page.json.data.length, 2);
  for (const bad of ["tab=nope", "limit=0", "flagged=maybe", "x=1"]) assert.equal((await api.get(`/admin/moderation/queue?${bad}`, admin.token)).status, 400, bad);
});

test("moderation checks (pure): price needs enough peers, thresholds, description length ignores HTML", { skip }, async () => {
  const { runChecks, MIN_PRICE_PEERS } = await import("../src/modules/service/service.admin.service.js");
  const row = (over: Record<string, unknown> = {}) => ({ id: "1", title: "Some title", description: `<p>${"word ".repeat(12)}</p>`, price: 100, categoryId: "c", providerId: "p", _count: { images: 3 }, ...over }) as never;
  assert.deepEqual(runChecks(row(), [100, 100, 100], []), []);
  assert.equal(MIN_PRICE_PEERS, 3);
  assert.deepEqual(runChecks(row({ price: 9999 }), [100, 100], []), [], "two peers are not enough to judge a price");
  assert.equal(runChecks(row({ price: 201 }), [100, 100, 100], []).length, 1, "above 2x median");
  assert.equal(runChecks(row({ price: 200 }), [100, 100, 100], []).length, 0, "exactly 2x is fine");
  assert.equal(runChecks(row({ price: 39 }), [100, 100, 100], []).length, 1, "below 0.4x median");
  assert.equal(runChecks(row({ price: 40 }), [100, 100, 100], []).length, 0);
  assert.equal(runChecks(row({ price: 150 }), [10, 100, 100, 100, 100], []).length, 0, "median, not mean, is used");
  assert.equal(runChecks(row({ description: "<p><strong>short</strong></p><p>text</p>" }), [], []).map((c) => c.key)[0], "description");
  assert.equal(runChecks(row(), [], ["some title"]).map((c) => c.key)[0], "duplicate");
  assert.equal(runChecks(row(), [], ["Completely different words here"]).length, 0);
  assert.equal(runChecks(row({ _count: { images: 2 } }), [], []).length, 0, "two images are enough");
  assert.equal(runChecks(row({ _count: { images: 1 } }), [], [])[0]!.key, "images");
});

test("service data is cleaned up with its images on hard delete and respects maintenance mode for writes", { skip }, async () => {
  const cat = await makeCategory();
  const p = await makeProvider(true);
  const customer = await createAccount("CUSTOMER");
  const s = await seedService(p.account.id, cat.id);
  const prisma = await db();
  await api.post(`/me/favorites/${s.id}`, customer.token);
  await prisma.service.delete({ where: { id: s.id } });
  assert.equal(await prisma.serviceImage.count({ where: { serviceId: s.id } }), 0, "images cascade");
  assert.equal(await prisma.favorite.count({ where: { serviceId: s.id } }), 0, "favourites cascade");

  // maintenance mode blocks provider/customer writes but not the public catalogue
  assert.equal((await api.patch("/admin/settings/maintenance", admin.token, { enabled: true, message: "<p>Back soon</p>" })).status, 200);
  try {
    assert.equal((await api.post("/provider/services", p.token, body(cat.id))).status, 503);
    assert.equal((await api.get("/services")).status, 200);
    assert.equal((await api.post("/admin/services/00000000-0000-4000-8000-000000000000/approve", admin.token, {})).status, 404, "admins are exempt");
  } finally {
    await api.patch("/admin/settings/maintenance", admin.token, { enabled: false, message: "" });
  }
});
