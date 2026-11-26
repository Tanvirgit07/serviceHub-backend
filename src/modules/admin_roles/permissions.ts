/** Admin permission model: MODULES × ACTIONS (mirrors the admin dashboard's permission matrix). */
export const MODULES = [
  "Customers", "Providers", "Businesses", "Services", "Orders", "Payments", "Disputes", "Reviews", "Support", "Reports", "Settings", "Staff",
] as const;
export const ACTIONS = ["view", "create", "edit", "delete", "approve"] as const;

export type ModuleName = (typeof MODULES)[number];
export type ActionName = (typeof ACTIONS)[number];
export type PermissionMap = Record<ModuleName, Record<ActionName, boolean>>;

export const buildPermissions = (rule: (m: ModuleName, a: ActionName) => boolean): PermissionMap => {
  const out = {} as PermissionMap;
  for (const m of MODULES) {
    out[m] = {} as Record<ActionName, boolean>;
    for (const a of ACTIONS) out[m][a] = rule(m, a);
  }
  return out;
};

/** Fills gaps with `false` and drops unknown keys, so stored JSON always has the full shape. */
export const normalizePermissions = (input: unknown): PermissionMap => {
  const src = (input && typeof input === "object" ? input : {}) as Record<string, Record<string, unknown>>;
  return buildPermissions((m, a) => src[m]?.[a] === true);
};

export const can = (permissions: unknown, module: ModuleName, action: ActionName): boolean =>
  (permissions as Partial<PermissionMap> | null)?.[module]?.[action] === true;

export const SUPER_ADMIN_KEY = "super_admin";

export interface SystemRoleDef { key: string; name: string; description: string; permissions: PermissionMap }

export const SYSTEM_ROLES: SystemRoleDef[] = [
  { key: SUPER_ADMIN_KEY, name: "Super Admin", description: "Full access to every module including settings and staff.", permissions: buildPermissions(() => true) },
  { key: "admin", name: "Admin", description: "Manage marketplace operations. No staff or settings changes.",
    permissions: buildPermissions((m, a) => !(m === "Staff" || m === "Settings") || a === "view") },
  { key: "support", name: "Support", description: "Handle customers, tickets and disputes.",
    permissions: buildPermissions((m, a) => (["Customers", "Support", "Disputes", "Orders", "Reviews"].includes(m) && (a === "view" || a === "edit")) || (m === "Providers" && a === "view")) },
  { key: "finance", name: "Finance", description: "Payments, refunds, payouts and reports.",
    permissions: buildPermissions((m, a) => (["Payments", "Reports"].includes(m) && a !== "delete") || (["Orders", "Providers"].includes(m) && a === "view")) },
  { key: "moderator", name: "Moderator", description: "Approve services, businesses and moderate reviews.",
    permissions: buildPermissions((m, a) => (["Services", "Businesses", "Reviews"].includes(m) && a !== "delete") || (m === "Providers" && a === "view")) },
];
