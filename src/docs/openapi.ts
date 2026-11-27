import { z } from "zod";
import { listEndpoints, type Endpoint } from "./registry.js";

type Json = Record<string, unknown>;
const PREFIX = "/api/v1";

const toSchema = (schema: unknown): Json | null => {
  try { return z.toJSONSchema(schema as z.ZodType, { unrepresentable: "any", io: "input" }) as Json; } catch { return null; }
};
const piece = (schema: unknown, key: "body" | "params" | "query"): Json | null => {
  const shape = (schema as { shape?: Record<string, unknown> } | null)?.shape;
  const inner = shape?.[key];
  return inner ? toSchema(inner) : null;
};

const tagOf = (path: string) => {
  const [first, second] = path.slice(PREFIX.length + 1).split("/");
  return ["admin", "provider", "me"].includes(first ?? "") && second ? `${first}/${second}` : (first ?? "root");
};
const openapiPath = (path: string) => path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");

const operation = (e: Endpoint): Json => {
  const params = [...e.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => ({ name: m[1]!, in: "path", required: true, schema: { type: "string" } }));
  const queryProps = (piece(e.schema, "query")?.properties ?? {}) as Record<string, Json>;
  const query = Object.entries(queryProps).map(([name, s]) => ({ name, in: "query", required: false, schema: s }));
  const body = e.method === "GET" || e.method === "DELETE" ? null : piece(e.schema, "body");
  const guard = [e.roles ? `Roles: ${e.roles.join(", ")}` : null, e.permission ? `Admin permission: ${e.permission.module} → ${e.permission.action}` : null].filter(Boolean).join(" · ");
  return {
    summary: `${e.method} ${openapiPath(e.path).slice(PREFIX.length)}`,
    tags: [tagOf(e.path)],
    description: [e.auth === "none" ? "Public." : e.auth === "optional" ? "Works signed in or out." : "Requires a Bearer access token.", guard].filter(Boolean).join(" "),
    ...(e.auth === "auth" ? { security: [{ bearerAuth: [] }] } : {}),
    "x-roles": e.roles, "x-permission": e.permission,
    parameters: [...params, ...query],
    ...(body ? { requestBody: { required: true, content: { "application/json": { schema: body } } } } : {}),
    responses: {
      "200": { description: "Success: `{ success, message, data, meta? }`" },
      "400": { description: "Validation error: `{ success: false, message, errors[] }`" },
      ...(e.auth === "auth" ? { "401": { description: "Missing, invalid or expired token" }, "403": { description: "Wrong role / missing permission / suspended account" } } : {}),
      "404": { description: "Not found (also used for records that belong to somebody else)" },
      "429": { description: "Too many requests" },
    },
  };
};

/** The whole API as an OpenAPI 3.1 document, generated from the live route table and the zod schemas — it cannot drift from the code. */
export const buildOpenApi = (root: object, serverUrl = ""): Json => {
  const paths: Record<string, Record<string, Json>> = {};
  for (const e of listEndpoints(root, PREFIX).sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))) {
    (paths[openapiPath(e.path)] ??= {})[e.method.toLowerCase()] = operation(e);
  }
  return {
    openapi: "3.1.0",
    info: { title: "ServiceHub API", version: "1.0.0", description: "Marketplace API for customers, providers and admins. Every response is `{ success, message, data, meta? }`; lists are paginated with `page` and `limit` (max 100)." },
    servers: [{ url: serverUrl || "/" }],
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } } },
    paths,
  };
};

/** A small, deterministic example for a JSON schema (used for the Postman bodies). */
const example = (s: Json | undefined, depth = 0): unknown => {
  if (!s || depth > 4) return null;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  if (s.const !== undefined) return s.const;
  if (Array.isArray(s.anyOf) && s.anyOf.length) return example((s.anyOf as Json[]).find((x) => x.type !== "null") ?? (s.anyOf as Json[])[0], depth + 1);
  switch (s.type) {
    case "string": return s.format === "uuid" ? "00000000-0000-4000-8000-000000000000" : s.format === "email" ? "user@example.com" : s.format === "date-time" ? "2026-12-01T10:00:00.000Z" : "text";
    case "number": case "integer": return typeof s.minimum === "number" ? Math.max(1, s.minimum as number) : 1;
    case "boolean": return true;
    case "array": return [example(s.items as Json, depth + 1)].filter((x) => x !== null);
    case "object": return Object.fromEntries(Object.entries((s.properties ?? {}) as Record<string, Json>).filter(([k]) => ((s.required ?? []) as string[]).includes(k)).map(([k, v]) => [k, example(v, depth + 1)]));
    default: return null;
  }
};

/** A Postman v2.1 collection: folders per area, `{{baseUrl}}` and `{{accessToken}}` variables, example bodies. */
export const buildPostman = (spec: Json): Json => {
  const folders = new Map<string, Json[]>();
  for (const [path, ops] of Object.entries(spec.paths as Record<string, Record<string, Json>>)) {
    for (const [method, op] of Object.entries(ops)) {
      const tag = ((op.tags as string[])[0] ?? "root");
      const bodySchema = ((op.requestBody as Json | undefined)?.content as Json | undefined)?.["application/json"] as Json | undefined;
      const url = path.replace(/\{([^}]+)\}/g, ":$1");
      (folders.get(tag) ?? folders.set(tag, []).get(tag)!).push({
        name: op.summary,
        request: {
          method: method.toUpperCase(),
          header: [{ key: "Content-Type", value: "application/json" }],
          ...(op.security ? { auth: { type: "bearer", bearer: [{ key: "token", value: "{{accessToken}}", type: "string" }] } } : { auth: { type: "noauth" } }),
          url: { raw: `{{baseUrl}}${url}`, host: ["{{baseUrl}}"], path: url.split("/").filter(Boolean), variable: [...path.matchAll(/\{([^}]+)\}/g)].map((m) => ({ key: m[1], value: "" })) },
          ...(bodySchema ? { body: { mode: "raw", raw: JSON.stringify(example(bodySchema.schema as Json), null, 2), options: { raw: { language: "json" } } } } : {}),
          description: op.description,
        },
      });
    }
  }
  return {
    info: { name: "ServiceHub API", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json", description: "Generated from the live route table: run `npm run docs:generate` to refresh it." },
    variable: [{ key: "baseUrl", value: "http://localhost:5100" }, { key: "accessToken", value: "" }],
    item: [...folders.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, item]) => ({ name, item })),
  };
};
