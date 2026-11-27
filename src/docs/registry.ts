import express from "express";

/**
 * Route registry. Installed before any router is created (see app.ts), it remembers every route and mount
 * that is registered, plus the guard middleware in front of each. Two consumers:
 *  - `openapi.ts` builds the API documentation from it,
 *  - tests/routeAudit.test.ts proves that every endpoint is either deliberately public or sits behind authentication,
 *    and that role-restricted endpoints refuse the wrong roles BEFORE they look at the request body.
 * It only observes; it never changes how a route behaves.
 */
type Fn = ((...args: never[]) => unknown) & { guard?: string; roles?: string[]; permission?: { module: string; action: string }; schema?: unknown };
interface Mw { fn: Fn; path: string; seq: number }
interface RouteRec { method: string; path: string; handlers: Fn[]; seq: number }
interface RouterRec { routes: RouteRec[]; mw: Mw[]; mounts: { path: string; child: object; seq: number }[] }

const records = new Map<object, RouterRec>();
let seq = 0;
const rec = (router: object): RouterRec => { let r = records.get(router); if (!r) { r = { routes: [], mw: [], mounts: [] }; records.set(router, r); } return r; };
const isRouter = (x: unknown): x is object => typeof x === "function" && Array.isArray((x as { stack?: unknown }).stack) && typeof (x as { handle?: unknown }).handle === "function";
const flat = (xs: unknown[]): unknown[] => xs.flat(Infinity);

let installed = false;
export const installRouteRegistry = () => {
  if (installed) return;
  installed = true;
  const proto = (express.Router as unknown as { prototype: Record<string, (...a: unknown[]) => unknown> }).prototype;
  const origUse = proto.use!;
  proto.use = function (this: object, ...args: unknown[]) {
    const path = typeof args[0] === "string" ? (args[0] as string) : "/";
    for (const fn of flat(typeof args[0] === "string" ? args.slice(1) : args)) {
      if (isRouter(fn)) rec(this).mounts.push({ path, child: fn, seq: seq++ });
      else if (typeof fn === "function") rec(this).mw.push({ fn: fn as Fn, path, seq: seq++ });
    }
    return origUse.apply(this, args);
  };
  for (const method of ["get", "post", "put", "patch", "delete"]) {
    const orig = proto[method]!;
    proto[method] = function (this: object, ...args: unknown[]) {
      if (typeof args[0] === "string") rec(this).routes.push({ method: method.toUpperCase(), path: args[0] as string, handlers: flat(args.slice(1)).filter((f) => typeof f === "function") as Fn[], seq: seq++ });
      return orig.apply(this, args);
    };
  }
};

export interface Endpoint {
  method: string;
  /** full path, e.g. /api/v1/provider/reviews/:id/reply */
  path: string;
  /** an authentication guard is in front: "auth" (required) | "optional" | "none" */
  auth: "auth" | "optional" | "none";
  roles: string[] | null;
  permission: { module: string; action: string } | null;
  /** zod schema of body/params/query, when the route validates through validateRequest */
  schema: unknown | null;
  /** is a validateRequest handler registered BEFORE the first role / permission guard? (that would leak validation errors to the wrong role) */
  validatesBeforeAuthorize: boolean;
}

const join = (a: string, b: string) => `${a.replace(/\/+$/, "")}/${b.replace(/^\/+/, "")}`.replace(/\/+$/, "") || "/";
const covers = (mwPath: string, routePath: string) => mwPath === "/" || routePath === mwPath || routePath.startsWith(`${mwPath.replace(/\/+$/, "")}/`);

/** Flatten the router tree below `root` (mounted at `prefix`) into one entry per endpoint. */
export const listEndpoints = (root: object, prefix = ""): Endpoint[] => {
  const out: Endpoint[] = [];
  type Inherited = { fn: Fn; absPath: string };
  const walk = (router: object, base: string, inherited: Inherited[]) => {
    const r = records.get(router);
    if (!r) return;
    for (const route of r.routes) {
      const abs = join(base, route.path);
      const chain: Fn[] = [
        ...inherited.filter((m) => covers(m.absPath, abs)).map((m) => m.fn),
        ...r.mw.filter((m) => m.seq < route.seq && covers(m.path, route.path)).map((m) => m.fn),
        ...route.handlers,
      ];
      const auth = chain.some((f) => f.guard === "auth") ? "auth" : chain.some((f) => f.guard === "optional") ? "optional" : "none";
      const firstValidate = chain.findIndex((f) => f.schema);
      const firstAuthz = chain.findIndex((f) => f.roles || f.permission);
      out.push({
        method: route.method, path: abs, auth, roles: chain.find((f) => f.roles)?.roles ?? null, permission: chain.find((f) => f.permission)?.permission ?? null,
        schema: chain.find((f) => f.schema)?.schema ?? null, validatesBeforeAuthorize: firstValidate >= 0 && firstAuthz >= 0 && firstValidate < firstAuthz,
      });
    }
    for (const m of r.mounts) {
      const mountAbs = join(base, m.path);
      const own = r.mw.filter((x) => x.seq < m.seq && covers(x.path, m.path)).map((x) => ({ fn: x.fn, absPath: join(base, x.path) }));
      walk(m.child, mountAbs, [...inherited, ...own]);
    }
  };
  walk(root, prefix, []);
  return out;
};
