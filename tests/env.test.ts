import assert from "node:assert/strict";
import test from "node:test";
import { parseEnv } from "../src/config/env.js";

const base = {
  DATABASE_URL: "postgresql://u:p@localhost:5432/db",
  JWT_ACCESS_SECRET: "a",
  JWT_REFRESH_SECRET: "b",
} as NodeJS.ProcessEnv;
const parse = (extra: Record<string, string> = {}) => parseEnv({ ...base, ...extra } as NodeJS.ProcessEnv);

test("CORS_ORIGINS parses a list, trims spaces and trailing slashes", () => {
  assert.deepEqual(parse({ CORS_ORIGINS: " http://localhost:3000/ , http://localhost:3001 " }).corsOrigins, ["http://localhost:3000", "http://localhost:3001"]);
});

test("defaults cover the website and the admin dashboard; legacy CORS_ORIGIN still works", () => {
  assert.deepEqual(parse().corsOrigins, ["http://localhost:3000", "http://localhost:3001"]);
  assert.deepEqual(parse({ CORS_ORIGIN: "https://servicehub.com" }).corsOrigins, ["https://servicehub.com"]);
});

test("a wildcard origin is rejected in production", () => {
  assert.throws(() => parse({ NODE_ENV: "production", CORS_ORIGINS: "*" }), /must not contain \*/);
  assert.doesNotThrow(() => parse({ NODE_ENV: "development", CORS_ORIGINS: "*" }));
});

test("rate-limit and proxy settings are validated", () => {
  assert.equal(parse().rateLimit.authMax, 30);
  assert.equal(parse({ AUTH_RATE_LIMIT_MAX: "5" }).rateLimit.authMax, 5);
  assert.throws(() => parse({ AUTH_RATE_LIMIT_MAX: "abc" }), /AUTH_RATE_LIMIT_MAX/);
  assert.equal(parse({ TRUST_PROXY: "1" }).trustProxy, 1);
  assert.equal(parse({ TRUST_PROXY: "0" }).trustProxy, 0);
  assert.throws(() => parse({ TRUST_PROXY: "-1" }), /TRUST_PROXY/);
});

test("required settings still fail fast", () => {
  assert.throws(() => parseEnv({ ...base, DATABASE_URL: "" } as NodeJS.ProcessEnv), /DATABASE_URL/);
  assert.throws(() => parseEnv({ ...base, JWT_ACCESS_SECRET: "" } as NodeJS.ProcessEnv), /JWT_ACCESS_SECRET/);
});

test("notifications: e-mail is optional, and half-configured settings fail at start-up", () => {
  const off = parse().notifications;
  assert.equal(off.emailEnabled, false);
  const on = parse({ SMTP_HOST: "smtp.example.com", SMTP_PORT: "465", SMTP_SECURE: "true", SMTP_USER: "u", SMTP_PASS: "p", MAIL_FROM: "ServiceHub <no-reply@example.com>" }).notifications;
  assert.equal(on.emailEnabled, true);
  assert.equal(on.smtp.port, 465);
  assert.equal(on.smtp.secure, true);
  assert.throws(() => parse({ SMTP_HOST: "smtp.example.com" }), /MAIL_FROM is required/);
  assert.throws(() => parse({ SMTP_HOST: "smtp.example.com", MAIL_FROM: "a@b.c", SMTP_USER: "u" }), /SMTP_USER and SMTP_PASS/);
  assert.throws(() => parse({ OUTBOX_INTERVAL_MS: "0" }), /positive integer/);
});
