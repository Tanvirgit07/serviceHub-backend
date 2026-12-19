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
import { SETTING_DEFAULTS, SETTING_GROUPS } from "../src/modules/platform/settings.schema.js";
import { SEED_CATEGORIES } from "../src/modules/categories/categories.seed.js";
import { seedDemoReviews } from "../src/modules/reviews/reviews.seed.js";
import { seedDemoPayments } from "../src/modules/payments/payments.seed.js";
import { seedDemoSubscriptions } from "../src/modules/subscriptions/subscriptions.seed.js";
import { seedExpanded } from "./seed.expanded.js";
import { ensureSystemRoles } from "../src/modules/admin_roles/systemRoles.js";
import { hhmmOf, localParts, zonedToUtc, addDays } from "../src/utils/timezone.js";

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

/** Demo catalogue: provider index → category slug → published services (2 images + highlights each). */
const IMG = (id: string) => `https://images.unsplash.com/${id}?auto=format&fit=crop&w=1200&q=80`;
const DEMO_SERVICES: { provider: number; category: string; title: string; description: string; price: number; duration: number; images: string[]; included: string[]; excluded: string[]; features: string[] }[] = [
  { provider: 0, category: "appliances", title: "AC Servicing & Gas Refill", description: "<p>Complete split and window AC servicing: filter wash, coil cleaning, gas pressure check and refill if needed. <strong>Free re-visit within 7 days.</strong></p>", price: 45, duration: 90, images: [IMG("photo-1631545806609-1d6b5c4e8e16"), IMG("photo-1585771724684-38269d6639fd")], included: ["Filter and coil cleaning", "Gas pressure check"], excluded: ["Spare parts"], features: ["7-day free re-visit", "Certified technician"] },
  { provider: 0, category: "appliances", title: "Refrigerator Repair at Home", description: "<p>Cooling problems, noisy compressors and door seal replacement for all major brands, diagnosed and repaired at your home.</p>", price: 38, duration: 120, images: [IMG("photo-1584568694244-14fbdf83bd30"), IMG("photo-1571175443880-49e1d25b2bc5")], included: ["On-site diagnosis"], excluded: ["Compressor replacement"], features: ["All major brands"] },
  { provider: 1, category: "cleaning", title: "Deep Home Cleaning", description: "<p>Top-to-bottom cleaning of kitchen, bathrooms, floors and windows by a trained two-person team with eco-friendly products.</p>", price: 85, duration: 240, images: [IMG("photo-1581578731548-c64695cc6952"), IMG("photo-1527515637462-cff94eecc1ac")], included: ["Kitchen and bathrooms", "Floor scrubbing"], excluded: ["Exterior windows"], features: ["Eco-friendly products", "Insured team"] },
  { provider: 1, category: "cleaning", title: "Sofa & Carpet Shampooing", description: "<p>Hot-water extraction shampooing that removes stains, dust mites and odours from sofas and carpets. Dry within a few hours.</p>", price: 55, duration: 150, images: [IMG("photo-1558317374-067fb5f30001"), IMG("photo-1600585152220-90363fe7e115")], included: ["Stain treatment"], excluded: ["Curtain cleaning"], features: ["Quick drying"] },
  { provider: 2, category: "plumbing", title: "Leak Detection & Pipe Repair", description: "<p>Fast detection of hidden leaks and repair of pipes, taps and joints. We carry common fittings so most jobs finish in one visit.</p>", price: 30, duration: 60, images: [IMG("photo-1585704032915-c3400ca199e7"), IMG("photo-1607472586893-edb57bdc0e39")], included: ["Leak detection", "Minor fittings"], excluded: ["Wall breaking and tiling"], features: ["Same-day visit"] },
  { provider: 2, category: "plumbing", title: "Bathroom Fitting Installation", description: "<p>Installation of commodes, basins, showers and faucets with a pressure test and a 30-day workmanship warranty.</p>", price: 70, duration: 180, images: [IMG("photo-1552321554-5fefe8c9ef14"), IMG("photo-1584622650111-993a426fbf0a")], included: ["Pressure test"], excluded: ["The fixtures themselves"], features: ["30-day warranty"] },
  { provider: 3, category: "electrical", title: "Home Wiring Safety Check", description: "<p>Full inspection of your home wiring, switchboards and earthing with a written report and fixes for common faults.</p>", price: 40, duration: 90, images: [IMG("photo-1621905251189-08b45d6a269e"), IMG("photo-1558618666-fcd25c85cd64")], included: ["Written safety report"], excluded: ["Rewiring"], features: ["Licensed electricians"] },
  { provider: 3, category: "electrical", title: "Light & Fan Installation", description: "<p>Installation or replacement of ceiling fans, chandeliers, LED panels and switches, tidy and safe.</p>", price: 25, duration: 60, images: [IMG("photo-1565814329452-e1efa11c5b89"), IMG("photo-1513506003901-1e6a229e2d15")], included: ["Installation and testing"], excluded: ["The fixtures"], features: ["Neat cable finishing"] },
  { provider: 4, category: "painting", title: "Interior Wall Painting", description: "<p>Professional interior painting with wall preparation, two coats of premium emulsion and clean-up. Price is per room.</p>", price: 120, duration: 480, images: [IMG("photo-1562259949-e8e7689d7828"), IMG("photo-1589939705384-5185137a7f0f")], included: ["Wall preparation", "Two coats"], excluded: ["Furniture moving"], features: ["Premium paint"] },
  { provider: 4, category: "painting", title: "Wall Touch-Up & Crack Filling", description: "<p>Repair of cracks, dents and damp patches followed by a colour-matched touch-up so repairs disappear.</p>", price: 60, duration: 180, images: [IMG("photo-1572981779307-38b8cabb2407"), IMG("photo-1595814433015-e6f5ce69614e")], included: ["Crack filling", "Colour matching"], excluded: ["Full repaint"], features: ["Colour matched"] },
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

  // Demo providers are already verified so the website has verified businesses out of the box.
  for (const p of PROVIDERS) {
    const biz = await prisma.businessProfile.findFirst({ where: { account: { email: `${slug(p.name)}@example.com` }, status: "PENDING", events: { none: {} } }, select: { id: true } });
    if (!biz) continue;
    await prisma.businessProfile.update({ where: { id: biz.id }, data: { status: "VERIFIED", verifiedAt: new Date(), city: "Dhaka" } });
    await prisma.verificationEvent.create({ data: { businessId: biz.id, title: "Verified", byName: "System (seed)", note: "<p>Demo business verified by the seed script.</p>", tone: "SUCCESS" } });
  }

  // Default platform settings — `update: {}` never overwrites values an admin already changed.
  for (const key of SETTING_GROUPS) {
    await prisma.platformSetting.upsert({ where: { key }, update: {}, create: { key, value: SETTING_DEFAULTS[key] } });
  }

  // Starter categories — created only when the slug is missing, so admin edits are never overwritten.
  for (const [i, c] of SEED_CATEGORIES.entries()) {
    if (await prisma.category.findUnique({ where: { slug: c.slug }, select: { id: true } })) continue;
    await prisma.category.create({
      data: {
        slug: c.slug, name: c.name, description: c.description, image: c.image, commissionRate: c.commissionRate, sortOrder: i,
        subCategories: { create: c.subCategories.map((name, j) => ({ name, sortOrder: j })) },
      },
    });
  }

  // Demo services (published) — created only when the provider has no service with that title yet.
  for (const d of DEMO_SERVICES) {
    const p = PROVIDERS[d.provider]!;
    const provider = await prisma.account.findUnique({ where: { email: `${slug(p.name)}@example.com` }, select: { id: true } });
    if (!provider || (await prisma.service.findFirst({ where: { providerId: provider.id, title: d.title }, select: { id: true } }))) continue;
    const category = await prisma.category.findUnique({ where: { slug: d.category }, select: { id: true, subCategories: { orderBy: { sortOrder: "asc" }, take: 1, select: { id: true } } } });
    if (!category) continue;
    const highlights = [
      ...d.included.map((text) => ({ type: "INCLUDED" as const, text })),
      ...d.excluded.map((text) => ({ type: "EXCLUDED" as const, text })),
      ...d.features.map((text) => ({ type: "FEATURE" as const, text })),
    ].map((h, i) => ({ ...h, sortOrder: i }));
    await prisma.service.create({
      data: {
        providerId: provider.id, title: d.title, description: d.description, price: d.price, duration: d.duration, status: "PUBLISHED",
        categoryId: category.id, subCategoryId: category.subCategories[0]?.id,
        images: { create: d.images.map((url, i) => ({ url, publicId: `seed/${slug(d.title)}-${i}`, sortOrder: i })) },
        highlights: { create: highlights },
      },
    });
  }

  // Demo orders in every state (idempotent: the fixed numbers ORD-9001… are created once, with their timeline).
  const platformTz = SETTING_DEFAULTS.general.timezone;
  const demoOrders: { n: number; customer: number; service: string; day: number; hour: number; status: "PENDING" | "CONFIRMED" | "IN_PROGRESS" | "COMPLETED" | "CANCELLED" | "NO_SHOW"; paid?: boolean; cancelReason?: string }[] = [
    { n: 9001, customer: 0, service: "AC Servicing & Gas Refill", day: 3, hour: 10, status: "PENDING" },
    { n: 9002, customer: 1, service: "Deep Home Cleaning", day: 2, hour: 9, status: "CONFIRMED" },
    { n: 9003, customer: 2, service: "Leak Detection & Pipe Repair", day: 0, hour: 15, status: "IN_PROGRESS", paid: true },
    { n: 9004, customer: 3, service: "Home Wiring Safety Check", day: -4, hour: 11, status: "COMPLETED", paid: true },
    { n: 9005, customer: 4, service: "Interior Wall Painting", day: -2, hour: 9, status: "CANCELLED", cancelReason: "Plans changed, will rebook next month." },
    { n: 9006, customer: 5, service: "Sofa & Carpet Shampooing", day: -6, hour: 14, status: "NO_SHOW" },
    { n: 9007, customer: 0, service: "AC Servicing & Gas Refill", day: -9, hour: 10, status: "COMPLETED" },
    { n: 9008, customer: 1, service: "Deep Home Cleaning", day: -8, hour: 9, status: "COMPLETED" },
    { n: 9009, customer: 2, service: "Light & Fan Installation", day: -7, hour: 16, status: "COMPLETED" },
    { n: 9010, customer: 5, service: "AC Servicing & Gas Refill", day: -5, hour: 13, status: "COMPLETED" },
  ];
  for (const d of demoOrders) {
    const number = `ORD-${d.n}`;
    if (await prisma.order.findUnique({ where: { number }, select: { id: true } })) continue;
    const customer = await prisma.account.findUnique({ where: { email: `${slug(CUSTOMERS[d.customer]!)}@example.com` }, select: { id: true, name: true, addresses: { take: 1, select: { id: true, label: true, line1: true, area: true, city: true } } } });
    const service = await prisma.service.findFirst({ where: { title: d.service, status: "PUBLISHED" }, select: { id: true, providerId: true, price: true, duration: true } });
    const address = customer?.addresses[0];
    if (!customer || !service || !address) continue;

    const duration = service.duration ?? 60;
    const date = addDays(localParts(new Date(), platformTz).date, d.day);
    const start = zonedToUtc(date, hhmmOf(d.hour * 60), platformTz);
    const end = new Date(start.getTime() + duration * 60_000);
    const price = Number(service.price);
    const fee = SETTING_DEFAULTS.commission.platformFee;
    const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000);
    const log = (type: string, title: string, actorName: string, actorRole: "CUSTOMER" | "PROVIDER" | "SYSTEM", hoursAgo: number, toStatus: typeof d.status, fromStatus?: typeof d.status, note = "") =>
      ({ type, title, actorName, actorRole, toStatus, fromStatus, note, createdAt: at(hoursAgo) });
    const events = [log("created", "Order placed", customer.name, "CUSTOMER", 100, "PENDING")];
    if (d.status !== "PENDING" && d.status !== "CANCELLED") events.push(log("confirmed", "Accepted by the provider", "Provider", "PROVIDER", 90, "CONFIRMED", "PENDING"));
    if (d.status === "IN_PROGRESS" || d.status === "COMPLETED") events.push(log("started", "Work started", "Provider", "PROVIDER", 30, "IN_PROGRESS", "CONFIRMED"));
    if (d.status === "COMPLETED") events.push(log("completed", "Marked as completed", "Provider", "PROVIDER", 20, "COMPLETED", "IN_PROGRESS"));
    if (d.status === "NO_SHOW") events.push(log("no_show", "Customer did not show up", "Provider", "PROVIDER", 10, "NO_SHOW", "CONFIRMED"));
    if (d.status === "CANCELLED") events.push(log("cancelled", "Cancelled by the customer", customer.name, "CUSTOMER", 40, "CANCELLED", "PENDING", d.cancelReason));

    await prisma.order.create({
      data: {
        number, customerId: customer.id, serviceId: service.id, providerId: service.providerId, status: d.status,
        scheduledAt: start, endsAt: end, slot: `${hhmmOf(d.hour * 60)} – ${hhmmOf(d.hour * 60 + duration)}`, durationMinutes: duration,
        addressId: address.id, addressSnapshot: { label: address.label, line1: address.line1, area: address.area, city: address.city },
        notes: "Please call before arriving.", amount: price, platformFee: fee, total: price + fee,
        paymentStatus: d.paid ? "PAID" : "UNPAID", paymentMethod: d.paid ? "CARD" : undefined,
        startedAt: d.status === "IN_PROGRESS" || d.status === "COMPLETED" ? at(30) : undefined, completedAt: d.status === "COMPLETED" ? at(20) : undefined,
        cancelledAt: d.status === "CANCELLED" ? at(40) : undefined, cancelledBy: d.status === "CANCELLED" ? "CUSTOMER" : undefined, cancelReason: d.cancelReason,
        events: { create: events },
      },
    });
  }

  await seedDemoPayments();
  await seedDemoReviews();
  await seedExpanded(demoPassword);
  await seedDemoSubscriptions();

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
