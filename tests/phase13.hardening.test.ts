import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import jwt from "jsonwebtoken";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";
import { env, parseEnv } from "../src/config/env.js";
import { verifyAccessToken } from "../src/utils/jwt.js";
import { reportError } from "../src/config/monitoring.js";
import { buildOpenApi, buildPostman } from "../src/docs/openapi.js";

const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
let server: Awaited<ReturnType<typeof startTestServer>>;
let api: ReturnType<typeof apiClient>;
let root: Awaited<ReturnType<typeof createAdmin>>;
const uniq = () => Math.random().toString(36).slice(2, 8);
const db = async () => (await import("../src/config/prisma.js")).prisma;

before(async () => {
  if (skip) return;
  server = await startTestServer();
  api = apiClient(server.url);
  root = await createAdmin("super_admin");
});
after(async () => { if (skip) return; await server.close(); await disconnectDb(); });

const perms = (grant: Record<string, string[]>) => Object.fromEntries(Object.entries(grant).map(([m, actions]) => [m, Object.fromEntries(actions.map((a) => [a, true]))]));

/* ------------------------------------------------------------------------------------------ privilege escalation */
test("admin roles: nobody can grant more power than they hold (no back door to Super Admin)", { skip }, async () => {
  const prisma = await db();
  // a custom role that may manage staff and roles, and nothing else of note
  const mk = await api.post("/admin/roles", root.token, { name: `Staff manager ${uniq()}`, description: "manages people", permissions: perms({ Staff: ["view", "create", "edit", "delete"], Customers: ["view"] }) });
  assert.equal(mk.status, 201, mk.text);
  const manager = await createAccount("ADMIN", { adminRoleId: mk.json.data.id as string, name: "Manager" });
  const victim = await createAdmin("moderator");
  const superId = (await prisma.adminRole.findUniqueOrThrow({ where: { key: "super_admin" } })).id;
  const adminRoleId = (await prisma.adminRole.findUniqueOrThrow({ where: { key: "admin" } })).id;
  const modRoleId = (await prisma.adminRole.findUniqueOrThrow({ where: { key: "moderator" } })).id;

  // can't mint a role with permissions they don't have…
  const bad = await api.post("/admin/roles", manager.token, { name: `Sneaky ${uniq()}`, description: "x", permissions: perms({ Settings: ["edit"] }) });
  assert.equal(bad.status, 403, bad.text);
  assert.match(bad.json.message, /Settings/);
  // …nor copy a stronger role
  assert.equal((await api.post("/admin/roles", manager.token, { name: `Copy ${uniq()}`, description: "x", permissions: {}, copyFromId: superId })).status, 403);
  // a role that is within their own powers is fine
  const ok = await api.post("/admin/roles", manager.token, { name: `Viewer ${uniq()}`, description: "ok", permissions: perms({ Customers: ["view"] }) });
  assert.equal(ok.status, 201, ok.text);
  // can't widen a role they (or anyone) hold beyond their own powers
  assert.equal((await api.patch(`/admin/roles/${mk.json.data.id}`, manager.token, { permissions: perms({ Settings: ["edit"] }) })).status, 403, "adding Settings to their own role");
  assert.equal((await api.patch(`/admin/roles/${ok.json.data.id}`, manager.token, { permissions: perms({ Payments: ["approve"] }) })).status, 403);
  assert.equal((await api.patch(`/admin/roles/${ok.json.data.id}`, manager.token, { permissions: perms({ Customers: ["edit"] }) })).status, 403, "edit on Customers is more than they have (view)");

  // staff: can't invite anybody as Super Admin / Admin (more than they hold)…
  const invite = (roleId: string) => api.post("/admin/staff", manager.token, { name: "New Person", email: `new.${uniq()}@test.local`, roleId });
  assert.equal((await invite(superId)).status, 403);
  assert.equal((await invite(adminRoleId)).status, 403);
  assert.equal((await invite(ok.json.data.id)).status, 201, "…but can invite into a role within their powers");
  // …can't promote someone to Super Admin, nor touch somebody stronger than themselves
  assert.equal((await api.patch(`/admin/staff/${victim.account.id}`, manager.token, { roleId: superId })).status, 403);
  const strong = await createAdmin("admin");
  assert.equal((await api.patch(`/admin/staff/${strong.account.id}`, manager.token, { status: "INACTIVE" })).status, 403, "can't deactivate an Admin (stronger than Customers:view + Staff)");
  assert.equal((await api.del(`/admin/staff/${strong.account.id}`, manager.token)).status, 403);
  assert.equal((await api.post(`/admin/staff/${strong.account.id}/resend-invite`, manager.token, {})).status, 403);
  assert.equal((await prisma.account.findUniqueOrThrow({ where: { id: strong.account.id } })).status, "ACTIVE", "nothing changed");
  // a teammate who holds no more than they do can be managed (Moderator has Services/Businesses/Reviews, which Manager lacks → also refused)
  assert.equal((await api.patch(`/admin/staff/${victim.account.id}`, manager.token, { name: "Renamed Moderator" })).status, 403, "Moderator holds powers the manager lacks");
  const peer = await createAccount("ADMIN", { adminRoleId: ok.json.data.id as string, name: "Peer" });
  assert.equal((await api.patch(`/admin/staff/${peer.account.id}`, manager.token, { name: "Renamed Peer" })).status, 200, "…but a Customers-viewer is within the manager's powers");
  void modRoleId;

  // the Super Admin can still do all of it
  assert.equal((await api.post("/admin/roles", root.token, { name: `Anything ${uniq()}`, description: "x", permissions: perms({ Settings: ["edit"] }) })).status, 201);
  assert.equal((await api.patch(`/admin/staff/${strong.account.id}`, root.token, { name: "Renamed by root" })).status, 200);
});

/* ------------------------------------------------------------------------------------------ tokens */
test("tokens: the algorithm is pinned, forged / foreign tokens are refused, and a secret can be rotated without logging anyone out", { skip }, async () => {
  const user = await createAccount("CUSTOMER");
  const payload = { id: user.account.id, email: user.account.email, role: "CUSTOMER" };
  // the real thing works
  assert.equal((await api.get("/me", user.token)).status, 200);
  // wrong algorithm, no signature, wrong secret, expired
  const hs512 = jwt.sign(payload, env.jwt.accessSecret, { algorithm: "HS512" });
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.`;
  const wrongSecret = jwt.sign(payload, "some-other-secret");
  const expired = jwt.sign(payload, env.jwt.accessSecret, { expiresIn: -10 });
  for (const [name, t] of [["HS512", hs512], ["alg none", none], ["wrong secret", wrongSecret], ["expired", expired]] as const) {
    assert.equal((await api.get("/me", t)).status, 401, name);
  }
  // an ADMIN claim on a customer's token signed with a wrong secret changes nothing
  assert.equal((await api.get("/admin/staff", jwt.sign({ ...payload, role: "ADMIN" }, "guess"))).status, 401);

  // rotation: while JWT_ACCESS_SECRET_PREVIOUS is set, tokens signed with the old secret still verify; afterwards they don't
  const old = jwt.sign(payload, "the-old-secret", { algorithm: "HS256" });
  assert.throws(() => verifyAccessToken(old));
  env.jwt.accessSecretPrevious = "the-old-secret";
  try {
    assert.equal(verifyAccessToken<{ id: string }>(old).id, user.account.id);
    assert.equal((await api.get("/me", old)).status, 200, "still signed in during the rotation window");
    assert.throws(() => verifyAccessToken(jwt.sign(payload, "the-old-secret", { expiresIn: -5 })), /expired/, "an expired token stays expired");
    assert.throws(() => verifyAccessToken(wrongSecret));
  } finally { env.jwt.accessSecretPrevious = undefined; }
  assert.equal((await api.get("/me", old)).status, 401, "after the window the old secret is dead");
  assert.equal(parseEnv({ DATABASE_URL: "postgresql://u:p@h:5432/d", JWT_ACCESS_SECRET: "new", JWT_REFRESH_SECRET: "new2", JWT_ACCESS_SECRET_PREVIOUS: "old" } as NodeJS.ProcessEnv).jwt.accessSecretPrevious, "old");
});

/* ------------------------------------------------------------------------------------------ e-mails */
test("password reset and staff invitations are e-mailed (through the outbox), without revealing whether an account exists", { skip }, async () => {
  const prisma = await db();
  const user = await createAccount("CUSTOMER", { email: `reset.${uniq()}@test.local`, name: "Rina Reset" });
  const ok = await api.post("/auth/forgot-password", undefined, { email: user.account.email });
  const nope = await api.post("/auth/forgot-password", undefined, { email: `nobody.${uniq()}@test.local` });
  assert.equal(ok.status, 200, ok.text); assert.equal(nope.status, 200);
  assert.equal(ok.json.message, nope.json.message, "same answer either way");
  const mail = await prisma.outbox.findFirstOrThrow({ where: { userId: user.account.id, channel: "EMAIL" }, orderBy: { createdAt: "desc" } });
  assert.equal(mail.to, user.account.email);
  assert.match(mail.subject, /Reset your ServiceHub password/);
  assert.match(mail.body, /reset-password\?token=/);
  assert.ok(mail.body.includes(ok.json.data.devResetToken), "the link carries the token that actually works");
  assert.equal(await prisma.outbox.count({ where: { to: { startsWith: "nobody." } } }), 0, "nothing is queued for an unknown address");
  assert.equal((await api.post("/auth/reset-password", undefined, { token: ok.json.data.devResetToken, password: "Brand-new-Pass1!" })).status, 200);

  // staff invitation
  const role = await prisma.adminRole.findUniqueOrThrow({ where: { key: "moderator" } });
  const inv = await api.post("/admin/staff", root.token, { name: "Ivy Invited", email: `invite.${uniq()}@test.local`, roleId: role.id });
  assert.equal(inv.status, 201, inv.text);
  const im = await prisma.outbox.findFirstOrThrow({ where: { userId: inv.json.data.staff.id as string }, orderBy: { createdAt: "desc" } });
  assert.match(im.subject, /invited to the ServiceHub admin team/);
  assert.ok(im.body.includes(inv.json.data.inviteToken));
  assert.equal((await api.post(`/admin/staff/${inv.json.data.staff.id}/resend-invite`, root.token, {})).status, 200);
  assert.equal(await prisma.outbox.count({ where: { userId: inv.json.data.staff.id as string } }), 2, "the re-invite is e-mailed too");
});

/* ------------------------------------------------------------------------------------------ docs */
test("API docs: the OpenAPI document and Postman collection are generated from the live routes", { skip }, async () => {
  const spec = await api.get("/openapi.json");
  assert.equal(spec.status, 200, spec.text);
  assert.equal(spec.json.openapi, "3.1.0");
  assert.ok(Object.keys(spec.json.paths).length > 200);
  assert.ok(spec.json.components.securitySchemes.bearerAuth);
  const review = spec.json.paths["/api/v1/orders/{id}/review"].post;
  assert.deepEqual(review["x-roles"], ["CUSTOMER"]);
  assert.deepEqual(review.security, [{ bearerAuth: [] }]);
  assert.deepEqual(review.requestBody.content["application/json"].schema.required, ["rating"]);
  assert.ok(review.parameters.some((p: any) => p.name === "id" && p.in === "path"));
  assert.equal(spec.json.paths["/api/v1/plans"].get.security, undefined, "public endpoints have no security requirement");
  const resolve = spec.json.paths["/api/v1/admin/disputes/{id}/resolve"].post;
  assert.deepEqual(resolve["x-permission"], { module: "Disputes", action: "approve" });
  const page = await fetch(`${server.url}/api/v1/docs`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /unpkg\.com/);
  assert.match(await page.text(), /SwaggerUIBundle/);

  const { apiRouter } = await import("../src/routes/index.js");
  const built = buildOpenApi(apiRouter) as { paths: Record<string, object> };
  const pm = buildPostman(built as never) as { variable: { key: string }[]; item: { name: string; item: { request: { method: string; body?: { raw: string } } }[] }[] };
  assert.deepEqual(pm.variable.map((v) => v.key), ["baseUrl", "accessToken"]);
  assert.ok(pm.item.length > 10);
  const orders = pm.item.flatMap((f) => f.item).find((i) => i.request.method === "POST" && i.request.body?.raw.includes("rating"));
  assert.ok(orders, "request bodies carry an example");
  // docs are off in production unless asked for
  const prod = { DATABASE_URL: "postgresql://u:p@h:5432/d", JWT_ACCESS_SECRET: "a", JWT_REFRESH_SECRET: "b", NODE_ENV: "production", PAYMENT_WEBHOOK_SECRET: "x".repeat(40), PAYOUT_ENCRYPTION_KEY: "a".repeat(64), CORS_ORIGINS: "https://a.example" } as NodeJS.ProcessEnv;
  assert.equal(parseEnv(prod).monitoring.docsEnabled, false);
  assert.equal(parseEnv({ ...prod, ENABLE_API_DOCS: "true" }).monitoring.docsEnabled, true);
});

/* ------------------------------------------------------------------------------------------ transport */
test("HTTP hardening: security headers, CORS allow-list, body-size limit, no stack traces, error reporting is inert without a DSN", { skip }, async () => {
  const live = await fetch(`${server.url}/api/v1/health/live`);
  assert.equal(live.headers.get("x-content-type-options"), "nosniff");
  assert.equal(live.headers.get("x-powered-by"), null);
  assert.ok(live.headers.get("strict-transport-security"));
  assert.equal(live.headers.get("cache-control"), "no-store");

  const allowed = await fetch(`${server.url}/api/v1/health/live`, { headers: { Origin: "http://localhost:3000" } });
  assert.equal(allowed.headers.get("access-control-allow-origin"), "http://localhost:3000");
  const evil = await fetch(`${server.url}/api/v1/health/live`, { headers: { Origin: "https://evil.example" } });
  assert.equal(evil.headers.get("access-control-allow-origin"), null, "an unknown website gets no CORS permission");
  const pre = await fetch(`${server.url}/api/v1/orders`, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
  assert.equal(pre.headers.get("access-control-allow-origin"), null);

  const big = await fetch(`${server.url}/api/v1/auth/signin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "a@b.c", password: "x".repeat(1_200_000) }) });
  assert.equal(big.status, 413, "bodies over 1 MB are refused");
  const broken = await fetch(`${server.url}/api/v1/auth/signin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
  assert.equal(broken.status, 400);
  const body = await broken.text();
  assert.ok(!/at .*\(.*\.ts/.test(body) && !body.includes("node_modules"), "no stack trace in an error response");
  const missing = await fetch(`${server.url}/api/v1/definitely/not/here`);
  assert.equal(missing.status, 404);

  assert.doesNotThrow(() => reportError(new Error("boom"), { requestId: "r1", method: "GET", path: "/x" }));
  assert.equal(env.monitoring.sentryDsn, undefined);
  assert.equal(parseEnv({ DATABASE_URL: "postgresql://u:p@h:5432/d", JWT_ACCESS_SECRET: "a", JWT_REFRESH_SECRET: "b", API_RATE_LIMIT_MAX: "100" } as NodeJS.ProcessEnv).rateLimit.apiMax, 100);
  assert.throws(() => parseEnv({ DATABASE_URL: "postgresql://u:p@h:5432/d", JWT_ACCESS_SECRET: "a", JWT_REFRESH_SECRET: "b", API_RATE_LIMIT_MAX: "0" } as NodeJS.ProcessEnv), /positive integer/);
});

/* ------------------------------------------------------------------------------------------ legacy data exposure */
test("legacy endpoints no longer leak: GET /provider shows public data only, and the internal admin note never reaches the owner", { skip }, async () => {
  const prisma = await db();
  const customer = await createAccount("CUSTOMER");
  const ok = await createAccount("PROVIDER", { name: "Verified Vic", email: `vic.${uniq()}@test.local` });
  const hidden = await createAccount("PROVIDER", { name: "Pending Pat", email: `pat.${uniq()}@test.local` });
  const biz = async (p: typeof ok, name: string, status: "VERIFIED" | "PENDING") => {
    const r = await api.put("/provider/business", p.token, { businessName: name, phone: "+880 1711-000000", address: "Road 5, Dhanmondi", city: "Dhaka" });
    assert.equal(r.status, 200, r.text);
    await prisma.businessProfile.update({ where: { id: r.json.data.id }, data: { status, ...(status === "VERIFIED" ? { verifiedAt: new Date() } : {}) } });
    return r.json.data.id as string;
  };
  const okBiz = await biz(ok, `Vic's Repairs ${uniq()}`, "VERIFIED");
  const hiddenBiz = await biz(hidden, `Pat's Pending ${uniq()}`, "PENDING");
  await prisma.businessProfile.update({ where: { id: okBiz }, data: { adminNote: "INTERNAL: suspected duplicate account" } });
  await prisma.service.createMany({ data: [
    { providerId: ok.account.id, title: "Public service", description: "<p>A long enough description.</p>", price: 10, status: "PUBLISHED" },
    { providerId: ok.account.id, title: "Secret draft", description: "<p>A long enough description.</p>", price: 10, status: "DRAFT" },
  ] });

  const list = await api.get("/provider", customer.token);
  assert.equal(list.status, 200, list.text);
  const mine = (list.json.data as any[]).find((p) => p.id === ok.account.id);
  assert.ok(mine, "a verified provider is listed");
  assert.ok(!(list.json.data as any[]).some((p) => p.id === hidden.account.id), "an unverified business is not");
  assert.ok(!list.text.includes("@test.local"), "no e-mail addresses");
  assert.ok(!list.text.includes("INTERNAL") && !list.text.includes("adminNote"), "no internal note");
  assert.deepEqual(mine.services.map((s: any) => s.title), ["Public service"], "drafts stay private");
  assert.ok(!("email" in mine));
  assert.equal((await api.get(`/provider/${hidden.account.id}`, customer.token)).status, 404);
  const one = await api.get(`/provider/${ok.account.id}`, customer.token);
  assert.equal(one.status, 200);
  assert.ok(!one.text.includes("@test.local") && !one.text.includes("INTERNAL"));

  // the owner reading their own profile through the legacy endpoint
  const own = await api.get("/b_profile/me", ok.token);
  assert.equal(own.status, 200, own.text);
  assert.ok(!own.text.includes("INTERNAL") && !own.text.includes("adminNote"), "the admin note is not shown to the owner");
  const upd = await api.patch("/b_profile/me", ok.token, { description: "<p>Hello</p><script>alert(1)</script>" });
  assert.equal(upd.status, 200, upd.text);
  assert.ok(!upd.json.data.description.includes("script"), "rich text is sanitized on write");
  assert.ok(!upd.text.includes("INTERNAL"));
  await prisma.businessProfile.update({ where: { id: hiddenBiz }, data: { status: "REJECTED" } });
  await prisma.businessProfile.update({ where: { id: okBiz }, data: { status: "REJECTED" } });
});
