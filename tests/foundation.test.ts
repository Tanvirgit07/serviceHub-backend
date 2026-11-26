import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { startTestServer } from "./helpers/testApp.js";

let server: Awaited<ReturnType<typeof startTestServer>>;
before(async () => { server = await startTestServer(); });
after(async () => { await server.close(); });

test("root and health endpoints respond", async () => {
  const root = await fetch(`${server.url}/`);
  assert.equal(root.status, 200);
  assert.equal(((await root.json()) as { success: boolean }).success, true);
  const live = await fetch(`${server.url}/api/v1/health/live`);
  assert.equal(live.status, 200);
  assert.equal(live.headers.get("cache-control"), "no-store");
});

test("CORS: website and admin origins are allowed, unknown origins are not", async () => {
  for (const origin of ["http://localhost:3000", "http://localhost:3001"]) {
    const res = await fetch(`${server.url}/`, { headers: { Origin: origin } });
    assert.equal(res.headers.get("access-control-allow-origin"), origin);
  }
  const evil = await fetch(`${server.url}/`, { headers: { Origin: "https://evil.example.com" } });
  assert.equal(evil.headers.get("access-control-allow-origin"), null);
});

test("CORS preflight succeeds for the admin app and lists the allowed methods", async () => {
  const res = await fetch(`${server.url}/api/v1/auth/signin`, {
    method: "OPTIONS",
    headers: { Origin: "http://localhost:3001", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type,authorization" },
  });
  assert.ok(res.status === 204 || res.status === 200);
  assert.match(res.headers.get("access-control-allow-methods") ?? "", /PATCH/);
});

test("security headers (helmet) are present and x-powered-by is hidden", async () => {
  const res = await fetch(`${server.url}/`);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-powered-by"), null);
});

test("every response carries an X-Request-Id; a safe incoming id is reused, an unsafe one is replaced", async () => {
  const generated = await fetch(`${server.url}/`);
  assert.match(generated.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);
  const reused = await fetch(`${server.url}/`, { headers: { "X-Request-Id": "client-req-12345" } });
  assert.equal(reused.headers.get("x-request-id"), "client-req-12345");
  const replaced = await fetch(`${server.url}/`, { headers: { "X-Request-Id": "bad id with spaces <script>" } });
  assert.notEqual(replaced.headers.get("x-request-id"), "bad id with spaces <script>");
});

test("unknown routes return the JSON 404 shape and malformed JSON returns 400", async () => {
  const missing = await fetch(`${server.url}/api/v1/does-not-exist`);
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { success: boolean }).success, false);

  const bad = await fetch(`${server.url}/api/v1/auth/signin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
  assert.equal(bad.status, 400);
});
