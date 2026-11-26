import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test, { after } from "node:test";
import { startTestServer } from "./helpers/testApp.js";
import { createUser, disconnectDb, hasTestDb } from "./helpers/db.js";

// These tests need a real Postgres: run `npm run testdb:up && npm run test:db`. They are skipped otherwise.
const skip = hasTestDb() ? false : "TEST_DATABASE_URL is not set";

after(async () => { if (!skip) await disconnectDb(); });

test("createUser works for every role (proves the ADMIN enum migration is applied)", { skip }, async () => {
  for (const role of ["CUSTOMER", "PROVIDER", "ADMIN"] as const) {
    const { account, token } = await createUser(role);
    assert.equal(account.role, role);
    assert.ok(token.split(".").length === 3);
  }
});

test("signup → signin works, and nobody can self-register as ADMIN", { skip }, async () => {
  const server = await startTestServer();
  try {
    const email = `flow.${Date.now()}@test.local`;
    const json = { "Content-Type": "application/json" };
    const signup = await fetch(`${server.url}/api/v1/auth/signup`, { method: "POST", headers: json, body: JSON.stringify({ name: "Flow User", email, password: "Passw0rd!x" }) });
    assert.equal(signup.status, 201);
    const signin = await fetch(`${server.url}/api/v1/auth/signin`, { method: "POST", headers: json, body: JSON.stringify({ email, password: "Passw0rd!x" }) });
    assert.equal(signin.status, 200);
    const evil = await fetch(`${server.url}/api/v1/auth/signup`, { method: "POST", headers: json, body: JSON.stringify({ name: "Evil", email: `evil.${Date.now()}@test.local`, password: "Passw0rd!x", role: "ADMIN" }) });
    assert.equal(evil.status, 400);
  } finally {
    await server.close();
  }
});

test("seed creates 1 admin / 10 customers / 5 providers and is idempotent", { skip }, async () => {
  const { prisma } = await import("../src/config/prisma.js");
  const run = () => execFileSync(process.execPath, ["--import", "tsx", "prisma/seed.ts"], { env: { ...process.env }, stdio: "pipe" });
  run();
  const counts = async () => ({
    admin: await prisma.account.count({ where: { email: "admin@servicehub.com", role: "ADMIN" } }),
    customers: await prisma.account.count({ where: { email: { endsWith: "@example.com" }, role: "CUSTOMER" } }),
    providers: await prisma.account.count({ where: { email: { endsWith: "@example.com" }, role: "PROVIDER" } }),
    profiles: await prisma.businessProfile.count(),
  });
  const first = await counts();
  assert.equal(first.admin, 1);
  assert.equal(first.customers, 10);
  assert.equal(first.providers, 5);
  assert.ok(first.profiles >= 5);
  run(); // second run must not create duplicates
  assert.deepEqual(await counts(), first);
});
