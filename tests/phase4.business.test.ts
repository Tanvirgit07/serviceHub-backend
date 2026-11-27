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

const profile = (extra: Record<string, unknown> = {}) => ({ businessName: `Biz ${uniq()}`, phone: "+880 1711-000000", address: "Road 5, Dhanmondi", city: "Dhaka", ...extra });
const makeBusiness = async (extra: Record<string, unknown> = {}) => {
  const provider = await createAccount("PROVIDER");
  const res = await api.put("/provider/business", provider.token, profile(extra));
  assert.equal(res.status, 200, res.text);
  return { provider, id: res.json.data.id as string };
};
/** Documents normally arrive via Cloudinary; tests record them straight through the service. */
const addDoc = async (providerId: string, type: "TRADE_LICENSE" | "NID" | "TIN" | "OTHER" = "TRADE_LICENSE") => {
  const { recordDocument } = await import("../src/modules/business/business.service.js");
  return recordDocument(providerId, "Owner", type, { url: `https://res.cloudinary.com/x/doc-${uniq()}.pdf`, publicId: `x/${uniq()}`, bytes: 1234, fileName: "licence.pdf", mimeType: "application/pdf" });
};

test("business profile: onboarding, validation, sanitizing, access control", { skip }, async () => {
  const customer = await createAccount("CUSTOMER");
  const provider = await createAccount("PROVIDER");
  assert.equal((await api.get("/provider/business")).status, 401);
  assert.equal((await api.get("/provider/business", customer.token)).status, 403);

  assert.equal((await api.get("/provider/business", provider.token)).json.data, null, "no profile yet → null (UI shows the onboarding form)");
  assert.equal((await api.put("/provider/business", provider.token, { city: "Dhaka" })).status, 400, "first save needs name, phone and address");
  assert.equal((await api.put("/provider/business", provider.token, profile({ phone: "12" }))).status, 400);
  assert.equal((await api.put("/provider/business", provider.token, profile({ employees: -3 }))).status, 400);
  assert.equal((await api.put("/provider/business", provider.token, profile({ hack: 1 }))).status, 400);

  const created = await api.put("/provider/business", provider.token, profile({ description: '<p onclick="x()">Hello</p><script>1</script>', serviceAreas: ["Banani", "banani", "Gulshan"] }));
  assert.equal(created.status, 200);
  const b = created.json.data;
  assert.equal(b.status, "PENDING");
  assert.equal(b.description, "<p>Hello</p>");
  assert.deepEqual(b.serviceAreas, ["Banani", "Gulshan"], "case-insensitive duplicates removed");
  assert.equal(b.history[0].title, "Submitted for verification");
  assert.equal(b.adminNote, undefined, "internal note is never sent to the provider");

  const upd = await api.put("/provider/business", provider.token, { isAcceptingOrders: false, employees: 12 });
  assert.equal(upd.json.data.isAcceptingOrders, false);
  assert.equal(upd.json.data.employees, 12);
  assert.equal(upd.json.data.businessName, b.businessName, "partial update keeps the rest");

  const inactive = await createAdmin("super_admin");
  const cat = await api.post("/admin/categories", inactive.token, { name: `Cat ${uniq()}`, status: "INACTIVE" });
  assert.equal((await api.put("/provider/business", provider.token, { categoryId: cat.json.data.id })).status, 400, "inactive category rejected");
});

test("business settings: defaults, validation, persistence, needs a profile", { skip }, async () => {
  const noProfile = await createAccount("PROVIDER");
  assert.equal((await api.get("/provider/business/settings", noProfile.token)).status, 404);

  const { provider } = await makeBusiness();
  const def = (await api.get("/provider/business/settings", provider.token)).json.data;
  assert.equal(def.booking.maxPerDay, 8);
  assert.equal(def.hours.Friday.open, false);

  const next = { ...def, booking: { ...def.booking, maxPerDay: 20 }, payments: { card: false, bkash: true, nagad: false, cash: false } };
  assert.equal((await api.put("/provider/business/settings", provider.token, next)).status, 200);
  assert.equal((await api.get("/provider/business/settings", provider.token)).json.data.booking.maxPerDay, 20);

  assert.equal((await api.put("/provider/business/settings", provider.token, { ...next, payments: { card: false, bkash: false, nagad: false, cash: false } })).status, 400, "at least one method");
  assert.equal((await api.put("/provider/business/settings", provider.token, { ...next, hours: { ...def.hours, Monday: { open: true, from: "18:00", to: "09:00" } } })).status, 400, "closing before opening");
  assert.equal((await api.put("/provider/business/settings", provider.token, { ...next, booking: { ...next.booking, maxPerDay: 0 } })).status, 400);
  assert.equal((await api.put("/provider/business/settings", provider.token, { ...next, extra: 1 })).status, 400);
});

test("provider staff: CRUD and strict isolation between providers", { skip }, async () => {
  const a = await makeBusiness();
  const b = await makeBusiness();
  assert.equal((await api.post("/provider/staff", (await createAccount("PROVIDER")).token, { name: "No Biz", role: "MANAGER" })).status, 404, "needs a business first");

  const s = await api.post("/provider/staff", a.provider.token, { name: "Rafiq Islam", role: "MANAGER", email: "RAFIQ@Test.com", phone: "+880 1711-200100" });
  assert.equal(s.status, 201);
  assert.equal(s.json.data.email, "rafiq@test.com");
  assert.equal(s.json.data.status, "ACTIVE");
  const sid = s.json.data.id;

  assert.equal((await api.post("/provider/staff", a.provider.token, { name: "X", role: "BOSS" })).status, 400);
  assert.equal((await api.patch(`/provider/staff/${sid}`, a.provider.token, { status: "ON_LEAVE" })).json.data.status, "ON_LEAVE");
  assert.equal((await api.get("/provider/staff", a.provider.token)).json.data.length, 1);

  assert.equal((await api.get("/provider/staff", b.provider.token)).json.data.length, 0, "b sees none of a's staff");
  assert.equal((await api.patch(`/provider/staff/${sid}`, b.provider.token, { name: "Hijack" })).status, 404, "cannot edit another business's staff");
  assert.equal((await api.del(`/provider/staff/${sid}`, b.provider.token)).status, 404, "cannot delete another business's staff");
  assert.equal((await api.del(`/provider/staff/${sid}`, a.provider.token)).status, 200);
});

test("documents: validation, ownership, and the re-upload rules (REJECTED/VERIFIED ⇒ PENDING)", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const { provider, id } = await makeBusiness();
  const send = (token: string, form?: FormData) => fetch(`${server.url}/api/v1/provider/business/documents`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });

  const noFile = new FormData(); noFile.append("type", "NID");
  assert.equal((await send(provider.token, noFile)).status, 400, "no file");
  const badType = new FormData(); badType.append("type", "NID"); badType.append("file", new Blob(["x"], { type: "text/plain" }), "a.txt");
  assert.equal((await send(provider.token, badType)).status, 400, "only PDF/images");
  const badKind = new FormData(); badKind.append("type", "PASSPORT"); badKind.append("file", new Blob(["x"], { type: "application/pdf" }), "a.pdf");
  assert.equal((await send(provider.token, badKind)).status, 400, "unknown document type");

  // DB-level behaviour (what an upload does after Cloudinary accepted the file)
  const first = await addDoc(provider.account.id, "TRADE_LICENSE");
  assert.equal(first.status, "PENDING");
  await addDoc(provider.account.id, "NID");
  assert.equal((await api.get("/provider/business", provider.token)).json.data.documents.length, 2);

  await api.post(`/admin/businesses/${id}/reject`, admin.token, { note: "<p>Licence expired</p>" });
  const again = await addDoc(provider.account.id, "TRADE_LICENSE");
  assert.equal(again.status, "PENDING", "re-upload after rejection → back in the queue");
  const mine = (await api.get("/provider/business", provider.token)).json.data;
  assert.equal(mine.status, "PENDING");
  assert.equal(mine.documents.length, 2, "same type is REPLACED, not duplicated");
  assert.equal(mine.history.filter((e: { title: string }) => e.title === "Submitted for verification").length, 2, "second submission recorded");

  await api.post(`/admin/businesses/${id}/verify`, admin.token, {});
  assert.equal((await addDoc(provider.account.id, "TIN")).status, "VERIFIED", "a NEW document type does not unverify");
  assert.equal((await addDoc(provider.account.id, "NID")).status, "PENDING", "replacing a document of a verified business → review again");

  const docId = mine.documents[0].id;
  const other = await makeBusiness();
  assert.equal((await api.del(`/provider/business/documents/${docId}`, other.provider.token)).status, 404, "cannot delete someone else's document");
  assert.equal((await api.del(`/provider/business/documents/${docId}`, provider.token)).status, 200);
});

test("documents: without Cloudinary credentials the upload says so (503)", { skip: skip || (process.env.CLOUDINARY_CLOUD_NAME ? "Cloudinary is configured — would really upload" : false) }, async () => {
  const { provider } = await makeBusiness();
  const form = new FormData(); form.append("type", "NID"); form.append("file", new Blob(["x"], { type: "application/pdf" }), "a.pdf");
  const res = await fetch(`${server.url}/api/v1/provider/business/documents`, { method: "POST", headers: { Authorization: `Bearer ${provider.token}` }, body: form });
  assert.equal(res.status, 503);
});

test("admin businesses: RBAC, list filters/search/pagination, detail, validation", { skip }, async () => {
  const customer = await createAccount("CUSTOMER");
  const support = await createAdmin("support");   // no Businesses permission
  const moderator = await createAdmin("moderator"); // Businesses: view/create/edit/approve
  const tag = uniq();
  const a = await makeBusiness({ businessName: `Zed ${tag} A`, city: "Sylhet" });
  await makeBusiness({ businessName: `Zed ${tag} B`, city: "Dhaka" });

  assert.equal((await api.get("/admin/businesses")).status, 401);
  assert.equal((await api.get("/admin/businesses", customer.token)).status, 403);
  assert.equal((await api.get("/admin/businesses", support.token)).status, 403);
  assert.equal((await api.get("/admin/verifications", support.token)).status, 403);
  assert.equal((await api.get("/admin/businesses", moderator.token)).status, 200);

  const found = await api.get(`/admin/businesses?search=${tag}&limit=1&page=1&sortBy=businessName&sortOrder=asc`, moderator.token);
  assert.equal(found.json.meta.total, 2);
  assert.equal(found.json.data.length, 1);
  assert.equal(found.json.data[0].owner.password, undefined);
  assert.equal((await api.get(`/admin/businesses?search=${tag}&city=sylhet`, moderator.token)).json.meta.total, 1, "city filter is case-insensitive");
  assert.equal((await api.get(`/admin/businesses?search=${tag}&status=VERIFIED`, moderator.token)).json.meta.total, 0);

  assert.equal((await api.get("/admin/businesses?status=BOGUS", moderator.token)).status, 400);
  assert.equal((await api.get("/admin/businesses?sortBy=adminNote", moderator.token)).status, 400);
  assert.equal((await api.get("/admin/businesses?hack=1", moderator.token)).status, 400);

  await addDoc(a.provider.account.id);
  const d = (await api.get(`/admin/businesses/${a.id}`, moderator.token)).json.data;
  assert.equal(d.documents.length, 1);
  assert.equal(d.history.length, 1);
  assert.equal(d.owner.id, a.provider.account.id);
  assert.equal(d.adminNote, "");
  assert.equal((await api.get("/admin/businesses/00000000-0000-4000-8000-000000000000", moderator.token)).status, 404);
});

test("verification workflow: state machine, required notes, documents rule, audit and visibility to the provider", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const { provider, id } = await makeBusiness();

  assert.equal((await api.post(`/admin/businesses/${id}/verify`, admin.token, {})).status, 400, "cannot verify without documents");
  await addDoc(provider.account.id);

  assert.equal((await api.post(`/admin/businesses/${id}/reject`, admin.token, {})).status, 400, "reject needs a note");
  assert.equal((await api.post(`/admin/businesses/${id}/suspend`, admin.token, { note: "<p> </p>" })).status, 400, "blank note is not a reason");
  assert.equal((await api.post(`/admin/businesses/${id}/reactivate`, admin.token, {})).status, 409, "cannot reactivate a pending business");

  const ok = await api.post(`/admin/businesses/${id}/verify`, admin.token, { note: "<p>Looks <script>x</script>good</p>" });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.data.after, "VERIFIED");
  assert.equal((await api.post(`/admin/businesses/${id}/verify`, admin.token, {})).status, 409, "already verified");
  assert.equal((await api.post(`/admin/businesses/${id}/reject`, admin.token, { note: "late" })).status, 409, "cannot reject a verified business");

  const mine = (await api.get("/provider/business", provider.token)).json.data;
  assert.equal(mine.status, "VERIFIED");
  assert.ok(mine.verifiedAt);
  assert.equal(mine.documents[0].status, "APPROVED");
  assert.equal(mine.history[0].title, "Verified");
  assert.equal(mine.history[0].note, "<p>Looks good</p>", "note sanitized, visible to the provider");

  assert.equal((await api.post(`/admin/businesses/${id}/suspend`, admin.token, { note: "<p>Fraud report</p>" })).status, 200);
  assert.equal((await api.post(`/admin/businesses/${id}/suspend`, admin.token, { note: "again" })).status, 409);
  assert.equal((await api.post(`/admin/businesses/${id}/reactivate`, admin.token, {})).json.data.after, "VERIFIED", "reactivating a verified-before business restores it");

  const log = await api.get(`/admin/audit-logs?entityId=${id}&category=BUSINESS`, admin.token);
  assert.deepEqual(log.json.data.map((l: { action: string }) => l.action).sort(), ["business.reactivated", "business.suspended", "business.verified"]);
  const verified = log.json.data.find((l: { action: string }) => l.action === "business.verified");
  const detail = (await api.get(`/admin/audit-logs/${verified.id}`, admin.token)).json.data;
  assert.deepEqual(detail.before, { status: "PENDING" });
  assert.deepEqual(detail.after, { status: "VERIFIED" });
});

test("verification: reject → provider sees why; reactivating a never-verified business returns it to the queue", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const { provider, id } = await makeBusiness();
  await addDoc(provider.account.id);

  assert.equal((await api.post(`/admin/businesses/${id}/reject`, admin.token, { note: "<p>Licence expired</p>" })).status, 200);
  const mine = (await api.get("/provider/business", provider.token)).json.data;
  assert.equal(mine.status, "REJECTED");
  assert.equal(mine.history[0].note, "<p>Licence expired</p>");
  assert.equal(mine.documents[0].status, "REJECTED");

  const b2 = await makeBusiness();
  await api.post(`/admin/businesses/${b2.id}/suspend`, admin.token, { note: "Pending suspicious activity" });
  const re = await api.post(`/admin/businesses/${b2.id}/reactivate`, admin.token, {});
  assert.equal(re.json.data.after, "PENDING", "never verified → back to PENDING, not VERIFIED");
});

/** The queue is oldest-first and the shared test DB keeps growing, so page through until the row shows up. */
const findInQueue = async (token: string, businessId: string) => {
  for (let page = 1; page < 200; page++) {
    const res = await api.get(`/admin/verifications?status=PENDING&limit=100&page=${page}`, token);
    const row = res.json.data.find((r: { id: string }) => r.id === businessId);
    if (row || page >= res.json.meta.totalPages) return { row, meta: res.json.meta };
  }
  return { row: undefined, meta: undefined };
};

test("verification queue: status tabs, counts, attempt number and last decision", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const { provider, id } = await makeBusiness();
  await addDoc(provider.account.id);

  const { row, meta } = await findInQueue(admin.token, id);
  assert.equal(row.attempt, 1);
  assert.equal(row.documents.length, 1);
  assert.ok(row.submittedAt);
  assert.ok(meta.counts.PENDING >= 1);

  await api.post(`/admin/businesses/${id}/reject`, admin.token, { note: "<p>Blurry scan</p>" });
  await addDoc(provider.account.id); // resubmission
  const q2 = (await findInQueue(admin.token, id)).row;
  assert.equal(q2.attempt, 2, "second submission");
  assert.equal(q2.lastDecision.title, "Rejected");
  assert.equal(q2.lastDecision.note, "<p>Blurry scan</p>");

  assert.equal((await api.get("/admin/verifications?status=BOGUS", admin.token)).status, 400);
});

test("admin notes: private to admins, sanitized, audited", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const moderator = await createAdmin("moderator");
  const { provider, id } = await makeBusiness();

  const put = await api.put(`/admin/businesses/${id}/notes`, moderator.token, { note: '<p>Call owner</p><script>1</script>' });
  assert.equal(put.status, 200);
  assert.equal(put.json.data.note, "<p>Call owner</p>");
  assert.equal((await api.get(`/admin/businesses/${id}/notes`, admin.token)).json.data.note, "<p>Call owner</p>");
  assert.equal((await api.put(`/admin/businesses/${id}/notes`, provider.token, { note: "x" })).status, 403);
  assert.equal((await api.get("/provider/business", provider.token)).json.data.adminNote, undefined);
  assert.equal((await api.get(`/providers/${id}`)).json?.data?.adminNote, undefined);
  assert.equal((await api.get(`/admin/audit-logs?action=business.note&entityId=${id}`, admin.token)).json.meta.total, 1);
});

test("public provider profile: only VERIFIED businesses, by business id or account id, no private data", { skip }, async () => {
  const admin = await createAdmin("super_admin");
  const { provider, id } = await makeBusiness({ description: "<p>We fix ACs</p>", serviceAreas: ["Banani"] });

  assert.equal((await api.get(`/providers/${id}`)).status, 404, "pending → hidden");
  assert.equal((await api.get("/providers/not-a-uuid")).status, 400);

  await addDoc(provider.account.id);
  await api.post(`/admin/businesses/${id}/verify`, admin.token, {});
  const cat = await api.post("/admin/categories", admin.token, { name: `Cat ${uniq()}` });
  const svc = await api.post("/service/create-service", provider.token, { title: "AC service", description: "A long enough description", price: 99, categoryId: cat.json.data.id });
  assert.equal(svc.status, 201);
  assert.equal((await api.post(`/admin/services/${svc.json.data.id}/approve`, admin.token, {})).status, 200, "only published services appear on the public profile");

  const pub = await api.get(`/providers/${id}`);
  assert.equal(pub.status, 200);
  const d = pub.json.data;
  assert.equal(d.businessName.startsWith("Biz "), true);
  assert.equal(d.verified, true);
  assert.deepEqual(d.serviceAreas, ["Banani"]);
  assert.equal(d.services.length, 1);
  assert.equal(d.services[0].price, 99);
  assert.equal(d.adminNote, undefined);
  assert.equal(d.email, undefined);
  assert.equal(d.accountId, undefined);
  assert.equal((await api.get(`/providers/${provider.account.id}`)).status, 200, "also reachable by the owner's account id");

  await api.post(`/admin/businesses/${id}/suspend`, admin.token, { note: "Under investigation" });
  assert.equal((await api.get(`/providers/${id}`)).status, 404, "suspended → hidden again");
});
