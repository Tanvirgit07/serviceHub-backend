import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import authMiddleware from "../src/middlewares/auth.middleware.js";
import authorize, { requireAdmin } from "../src/middlewares/authorize.middleware.js";
import errorMiddleware from "../src/middlewares/error.middleware.js";
import { bearer, signTestToken } from "./helpers/auth.js";

const buildApp = () => {
  const app = express();
  app.get("/admin-only", authMiddleware, requireAdmin, (_req, res) => { res.json({ ok: true }); });
  app.get("/provider-only", authMiddleware, authorize("PROVIDER"), (_req, res) => { res.json({ ok: true }); });
  app.use(errorMiddleware);
  return app;
};

const withServer = async (fn: (url: string) => Promise<void>) => {
  const server = buildApp().listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try { await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); }
  finally { await new Promise((r) => server.close(r)); }
};

const user = (role: "CUSTOMER" | "PROVIDER" | "ADMIN") => ({ id: `id-${role}`, email: `${role}@test.local`, role });

test("no token → 401, customer/provider on an admin route → 403, admin → 200", async () => {
  await withServer(async (url) => {
    assert.equal((await fetch(`${url}/admin-only`)).status, 401);
    assert.equal((await fetch(`${url}/admin-only`, { headers: bearer(signTestToken(user("CUSTOMER"))) })).status, 403);
    assert.equal((await fetch(`${url}/admin-only`, { headers: bearer(signTestToken(user("PROVIDER"))) })).status, 403);
    assert.equal((await fetch(`${url}/admin-only`, { headers: bearer(signTestToken(user("ADMIN"))) })).status, 200);
  });
});

test("authorize() only lets the listed roles through", async () => {
  await withServer(async (url) => {
    assert.equal((await fetch(`${url}/provider-only`, { headers: bearer(signTestToken(user("PROVIDER"))) })).status, 200);
    assert.equal((await fetch(`${url}/provider-only`, { headers: bearer(signTestToken(user("CUSTOMER"))) })).status, 403);
    assert.equal((await fetch(`${url}/provider-only`, { headers: bearer(signTestToken(user("ADMIN"))) })).status, 403);
  });
});

test("a malformed or wrongly signed token → 401", async () => {
  await withServer(async (url) => {
    assert.equal((await fetch(`${url}/admin-only`, { headers: { Authorization: "Bearer not.a.jwt" } })).status, 401);
    assert.equal((await fetch(`${url}/admin-only`, { headers: { Authorization: "Token abc" } })).status, 401);
  });
});
