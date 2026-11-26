import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { createRateLimiter } from "../src/middlewares/rateLimit.middleware.js";

test("the rate limiter answers 429 with our JSON shape after the limit is reached", async () => {
  const app = express();
  app.use(createRateLimiter(2, 60_000));
  app.get("/", (_req, res) => { res.json({ ok: true }); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  try {
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(url)).status, 200);
    const blocked = await fetch(url);
    assert.equal(blocked.status, 429);
    const body = (await blocked.json()) as { success: boolean; message: string };
    assert.equal(body.success, false);
    assert.match(body.message, /too many/i);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
