import { randomUUID } from "node:crypto";
import type { Role } from "../../src/generated/prisma/enums.js";
import { signTestToken } from "./auth.js";

/** True only when a dedicated test database is configured (never the dev/prod DATABASE_URL). */
export const hasTestDb = () => Boolean(process.env.TEST_DATABASE_URL);

/**
 * Creates a user with the given role directly in the test database and returns it with a ready access token.
 * Use in DB-backed tests: `const { account, token } = await createUser("PROVIDER")`.
 */
export const createUser = async (role: Role, overrides: Partial<{ name: string; email: string }> = {}) => {
  if (!hasTestDb()) throw new Error("TEST_DATABASE_URL is not set — refusing to touch a real database");
  const { prisma } = await import("../../src/config/prisma.js");
  const account = await prisma.account.create({
    data: {
      name: overrides.name ?? `Test ${role.toLowerCase()}`,
      email: overrides.email ?? `${role.toLowerCase()}.${randomUUID()}@test.local`,
      password: "not-a-real-hash",
      role,
    },
  });
  return { account, token: signTestToken({ id: account.id, email: account.email, role: account.role }) };
};

export const disconnectDb = async () => {
  const { prisma } = await import("../../src/config/prisma.js");
  await prisma.$disconnect();
};

export const TEST_PASSWORD = "Passw0rd!1";

/** Creates an account with a REAL bcrypt password (so the sign-in endpoints work) and optional status. */
export const createAccount = async (
  role: Role,
  opts: Partial<{ name: string; email: string; status: "ACTIVE" | "INACTIVE" | "SUSPENDED" | "INVITED"; adminRoleId: string; password: string }> = {},
) => {
  if (!hasTestDb()) throw new Error("TEST_DATABASE_URL is not set — refusing to touch a real database");
  const [{ prisma }, { default: bcrypt }] = await Promise.all([import("../../src/config/prisma.js"), import("bcryptjs")]);
  const account = await prisma.account.create({
    data: {
      name: opts.name ?? `Test ${role.toLowerCase()}`,
      email: (opts.email ?? `${role.toLowerCase()}.${randomUUID()}@test.local`).toLowerCase(),
      password: await bcrypt.hash(opts.password ?? TEST_PASSWORD, 4),
      role,
      status: opts.status ?? "ACTIVE",
      adminRoleId: opts.adminRoleId,
    },
  });
  return { account, token: signTestToken({ id: account.id, email: account.email, role: account.role }) };
};

/** Creates an admin account holding one of the built-in roles (super_admin, admin, support, finance, moderator). */
export const createAdmin = async (roleKey: "super_admin" | "admin" | "support" | "finance" | "moderator" = "super_admin") => {
  const { ensureSystemRoles } = await import("../../src/modules/admin_roles/systemRoles.js");
  const roles = await ensureSystemRoles();
  const role = roles.find((r) => r.key === roleKey)!;
  return { ...(await createAccount("ADMIN", { adminRoleId: role.id, name: `Test ${roleKey}` })), role };
};

/** Small JSON client bound to a running test server. */
export const apiClient = (baseUrl: string) => {
  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* csv / empty */ }
    return { status: res.status, json, text };
  };
  return {
    get: (p: string, t?: string) => call("GET", p, t),
    post: (p: string, t?: string, b?: unknown) => call("POST", p, t, b ?? {}),
    patch: (p: string, t?: string, b?: unknown) => call("PATCH", p, t, b ?? {}),
    put: (p: string, t?: string, b?: unknown) => call("PUT", p, t, b ?? {}),
    del: (p: string, t?: string, b?: unknown) => call("DELETE", p, t, b),
  };
};
