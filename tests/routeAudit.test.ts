import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { apiClient, createAccount, createAdmin, disconnectDb, hasTestDb } from "./helpers/db.js";
import { startTestServer } from "./helpers/testApp.js";

/**
 * Route audit. Every endpoint of the API is discovered automatically (src/docs/registry.ts), so a route added tomorrow is
 * checked too. The rules:
 *  1. an endpoint without an authentication guard must be on the PUBLIC list below — adding a public route is a deliberate, reviewed act;
 *  2. every guarded endpoint answers 401 without a token and with a garbage token;
 *  3. an endpoint restricted to some roles refuses the other roles with 403 — and does so BEFORE it validates the request body;
 *  4. nothing under /admin is reachable by a customer or a provider, and nothing under /provider by a customer.
 */
const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";
const PUBLIC: string[] = [
  "GET /api/v1/health/live", "GET /api/v1/health/ready",
  "POST /api/v1/auth/*", // register, login, refresh, forgot / reset password, verify — each has its own rate limit and validation
  "GET /api/v1/public/platform", "GET /api/v1/categories", "GET /api/v1/categories/*",
  "GET /api/v1/providers/*", "GET /api/v1/services", "GET /api/v1/services/*", "GET /api/v1/plans",
  "GET /api/v1/service/all-services", // legacy public catalogue list (same data as GET /services)
  "POST /api/v1/payments/webhook", // signed by the gateway, verified in the handler
  "POST /api/v1/payments/sslcommerz/ipn", // SSLCOMMERZ server-to-server notification: nothing is believed until SSLCOMMERZ confirms it (validation API)
  "POST /api/v1/payments/sslcommerz/return", // the browser coming back from SSLCOMMERZ: only ever redirects; success is re-validated server-to-server
];
const publicMatch = (method: string, path: string) => PUBLIC.some((p) => {
  const [m, pat] = p.split(" ") as [string, string];
  if (m !== method) return false;
  return pat.endsWith("/*") ? path.startsWith(pat.slice(0, -1)) || path === pat.slice(0, -2) : path === pat;
});

let server: Awaited<ReturnType<typeof startTestServer>>;
let endpoints: import("../src/docs/registry.js").Endpoint[] = [];
let tokens: Record<"CUSTOMER" | "PROVIDER" | "ADMIN", string>;
const UUID = "00000000-0000-4000-8000-000000000000";
const fill = (path: string) => path.replace(/:[A-Za-z]+/g, UUID);

before(async () => {
  if (skip) return;
  server = await startTestServer();
  const { apiRouter } = await import("../src/routes/index.js");
  const { listEndpoints } = await import("../src/docs/registry.js");
  endpoints = listEndpoints(apiRouter, "/api/v1");
  tokens = { CUSTOMER: (await createAccount("CUSTOMER")).token, PROVIDER: (await createAccount("PROVIDER")).token, ADMIN: (await createAdmin("super_admin")).token };
});
after(async () => { if (skip) return; await server.close(); await disconnectDb(); });

const call = async (e: { method: string; path: string }, token?: string) => {
  const res = await fetch(`${server.url}${fill(e.path)}`, {
    method: e.method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", Accept: "application/json" },
    body: e.method === "GET" || e.method === "DELETE" ? undefined : "{}", signal: AbortSignal.timeout(5000),
  });
  await res.text().catch(() => "");
  return res.status;
};

test("the registry finds the whole API (sanity)", { skip }, () => {
  assert.ok(endpoints.length > 250, `only ${endpoints.length} endpoints found`);
  const has = (m: string, p: string) => endpoints.some((e) => e.method === m && e.path === p);
  assert.ok(has("POST", "/api/v1/orders/:id/review") && has("GET", "/api/v1/admin/overview") && has("POST", "/api/v1/conversations/:id/messages") && has("GET", "/api/v1/provider/analytics"));
  assert.equal(endpoints.find((e) => e.method === "GET" && e.path === "/api/v1/admin/overview")?.roles?.join(), "ADMIN");
  assert.equal(endpoints.find((e) => e.method === "POST" && e.path === "/api/v1/admin/disputes/:id/resolve")?.permission?.action, "approve");
});

test("no endpoint is public by accident", { skip }, () => {
  const open = endpoints.filter((e) => e.auth === "none" && !publicMatch(e.method, e.path));
  assert.deepEqual(open.map((e) => `${e.method} ${e.path}`), [], "these endpoints have no authentication and are not on the reviewed PUBLIC list");
});

test("every guarded endpoint refuses requests without a valid token (401)", { skip }, async () => {
  const guarded = endpoints.filter((e) => e.auth === "auth" && !e.path.endsWith("/me/stream"));
  const bad: string[] = [];
  for (const e of guarded) {
    const none = await call(e); const junk = await call(e, "not.a.token");
    if (none !== 401 || junk !== 401) bad.push(`${e.method} ${e.path} → ${none}/${junk}`);
  }
  assert.deepEqual(bad, []);
});

test("role-restricted endpoints refuse other roles with 403, before looking at the body", { skip }, async () => {
  const restricted = endpoints.filter((e) => e.auth === "auth" && (e.roles || e.permission) && !e.path.endsWith("/me/stream"));
  assert.ok(restricted.length > 150, `only ${restricted.length} restricted endpoints found`);
  const bad: string[] = [];
  for (const e of restricted) {
    const allowed = e.roles ?? ["ADMIN"]; // requirePermission only ever lets admins through
    for (const role of ["CUSTOMER", "PROVIDER", "ADMIN"] as const) {
      if (allowed.includes(role)) continue;
      const status = await call(e, tokens[role]);
      if (status !== 403) bad.push(`${e.method} ${e.path} as ${role} → ${status}`);
    }
  }
  assert.deepEqual(bad, []);
});

test("validation never runs before the role check", { skip }, () => {
  assert.deepEqual(endpoints.filter((e) => e.validatesBeforeAuthorize).map((e) => `${e.method} ${e.path}`), []);
});

test("area rules: /admin is admin-only, /provider/* never serves customers", { skip }, async () => {
  const bad: string[] = [];
  for (const e of endpoints.filter((x) => x.path.startsWith("/api/v1/admin/"))) {
    if (!e.roles && !e.permission) bad.push(`${e.method} ${e.path} has no role / permission guard`);
  }
  for (const e of endpoints.filter((x) => x.path.startsWith("/api/v1/provider/") && x.auth === "auth" && !x.path.endsWith("/me/stream"))) {
    if (e.roles && e.roles.includes("CUSTOMER")) bad.push(`${e.method} ${e.path} lets customers in`);
  }
  assert.deepEqual(bad, []);
});
