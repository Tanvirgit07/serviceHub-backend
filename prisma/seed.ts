/**
 * Seed: built-in admin roles, 1 super admin (+ 1 support admin), 10 customers (with phone + address), 5 providers (+ business profiles).
 * Idempotent — safe to run any number of times (upsert by email).
 *
 *   npm run db:seed
 *
 * Env: SEED_ADMIN_EMAIL, SEED_ADMIN_PASSWORD, SEED_SUPPORT_PASSWORD, SEED_DEMO_PASSWORD (all optional in development).
 * In production the admin password MUST be provided explicitly.
 */
import bcrypt from "bcryptjs";
import { env } from "../src/config/env.js";
import { prisma } from "../src/config/prisma.js";
import { ensureSystemRoles } from "../src/modules/admin_roles/systemRoles.js";

const adminEmail = (process.env.SEED_ADMIN_EMAIL ?? "admin@servicehub.com").trim().toLowerCase();
const adminPassword = process.env.SEED_ADMIN_PASSWORD ?? (env.nodeEnv === "production" ? "" : "Admin@12345");
const demoPassword = process.env.SEED_DEMO_PASSWORD ?? "Demo@12345";
const supportPassword = process.env.SEED_SUPPORT_PASSWORD ?? (env.nodeEnv === "production" ? "" : "Support@12345");

if (!adminPassword || adminPassword.length < 8) {
  throw new Error("SEED_ADMIN_PASSWORD (min 8 chars) is required to seed an admin account");
}

const CUSTOMERS = [
  "Tanvir Ahmed", "Sarah Khan", "Rafiq Hasan", "Nadia Islam", "Mahmud Alam",
  "Tania Rahman", "Imran Sheikh", "Farhana Begum", "Jamal Uddin", "Sumaiya Akter",
];
const PROVIDERS = [
  { name: "Tanvir Cooling Solutions", phone: "+880 1812-345678", address: "House 42, Road 11, Banani, Dhaka" },
  { name: "Sparkle Cleaners Ltd.", phone: "+880 1711-200100", address: "Level 3, Gulshan Avenue, Dhaka" },
  { name: "Dhaka Plumbing Care", phone: "+880 1811-300200", address: "Road 5, Dhanmondi, Dhaka" },
  { name: "VoltMaster Electricians", phone: "+880 1911-400300", address: "Sector 7, Uttara, Dhaka" },
  { name: "ColorCraft Painters", phone: "+880 1611-500400", address: "Block C, Bashundhara R/A, Dhaka" },
];

const CITIES = ["Dhaka", "Chattogram", "Sylhet", "Rajshahi", "Khulna", "Gazipur"];
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.|\.$/g, "");

const main = async () => {
  const adminHash = await bcrypt.hash(adminPassword, 12);
  const demoHash = await bcrypt.hash(demoPassword, 12);

  const roles = await ensureSystemRoles();
  const roleId = (key: string) => roles.find((r) => r.key === key)!.id;

  // `update` keeps existing passwords/data untouched on re-runs (it only repairs role links).
  await prisma.account.upsert({
    where: { email: adminEmail },
    update: { role: "ADMIN", adminRoleId: roleId("super_admin"), status: "ACTIVE" },
    create: { name: "Super Admin", email: adminEmail, password: adminHash, role: "ADMIN", status: "ACTIVE", adminRoleId: roleId("super_admin"), emailVerifiedAt: new Date() },
  });

  if (supportPassword.length >= 8) {
    await prisma.account.upsert({
      where: { email: "support@servicehub.com" },
      update: { role: "ADMIN", adminRoleId: roleId("support"), status: "ACTIVE" },
      create: { name: "Support Admin", email: "support@servicehub.com", password: await bcrypt.hash(supportPassword, 12), role: "ADMIN", status: "ACTIVE", adminRoleId: roleId("support"), emailVerifiedAt: new Date() },
    });
  }

  for (const [i, name] of CUSTOMERS.entries()) {
    const email = `${slug(name)}@example.com`;
    const account = await prisma.account.upsert({
      where: { email },
      update: {},
      create: { name, email, password: demoHash, role: "CUSTOMER", phone: `+880 17${String(10000000 + i * 137).slice(0, 8)}`, status: i === 8 ? "INACTIVE" : "ACTIVE" },
    });
    if ((await prisma.address.count({ where: { accountId: account.id } })) === 0) {
      await prisma.address.create({ data: { accountId: account.id, label: "Home", line1: `House ${10 + i}, Road ${i + 3}`, area: "Banani", city: CITIES[i % CITIES.length], isDefault: true } });
    }
  }

  for (const p of PROVIDERS) {
    const email = `${slug(p.name)}@example.com`;
    const account = await prisma.account.upsert({ where: { email }, update: {}, create: { name: p.name, email, password: demoHash, role: "PROVIDER", phone: p.phone } });
    await prisma.businessProfile.upsert({
      where: { accountId: account.id },
      update: {},
      create: { accountId: account.id, businessName: p.name, phone: p.phone, address: p.address, description: `${p.name} — trusted professionals in Dhaka.` },
    });
  }

  const [admins, customers, providers] = await Promise.all([
    prisma.account.count({ where: { role: "ADMIN", deletedAt: null } }),
    prisma.account.count({ where: { role: "CUSTOMER" } }),
    prisma.account.count({ where: { role: "PROVIDER" } }),
  ]);
  console.info(`Seed complete — admins: ${admins}, customers: ${customers}, providers: ${providers}`);
  console.info(`Admin login: ${adminEmail}${process.env.SEED_ADMIN_PASSWORD ? "" : " / Admin@12345 (development default)"}`);
};

main()
  .catch((error) => {
    console.error("Seed failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
