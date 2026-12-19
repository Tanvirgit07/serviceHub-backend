import bcrypt from "bcryptjs";
import { prisma } from "../src/config/prisma.js";
import { SETTING_DEFAULTS } from "../src/modules/platform/settings.schema.js";
import { recognizePayment, createRefundRow, applyRefund, refundableCents } from "../src/modules/payments/settle.js";
import { lockRatingTargets, recalcRatings } from "../src/modules/reviews/review.shared.js";
import { hhmmOf, localParts, zonedToUtc, addDays } from "../src/utils/timezone.js";

const IMG = (id: string, w = 1200) => `https://images.unsplash.com/${id}?auto=format&fit=crop&w=${w}&q=80`;

const AVATARS = [
  IMG("photo-1535713875002-d1d0cf377fde", 300),
  IMG("photo-1494790108377-be9c29b29330", 300),
  IMG("photo-1507003211169-0a1dd7228f2d", 300),
  IMG("photo-1517841905240-472988babdf9", 300),
  IMG("photo-1500648767791-00dcc994a43e", 300),
  IMG("photo-1544005313-94ddf0286df2", 300),
  IMG("photo-1506794778202-cad84cf45f1d", 300),
  IMG("photo-1534528741775-53994a69daeb", 300),
  IMG("photo-1519085360753-af0119f7cbe7", 300),
  IMG("photo-1524504388940-b1c1722653e1", 300),
];

const COVERS = [
  IMG("photo-1581578731548-c64695cc6952", 1400),
  IMG("photo-1621905251189-08b45d6a269e", 1400),
  IMG("photo-1585704032915-c3400ca199e7", 1400),
  IMG("photo-1562259949-e8e7689d7828", 1400),
  IMG("photo-1600585152220-90363fe7e115", 1400),
];

const SERVICE_PHOTOS: Record<string, string[]> = {
  appliances: [
    IMG("photo-1631545806609-1d6b5c4e8e16"),
    IMG("photo-1585771724684-38269d6639fd"),
    IMG("photo-1584568694244-14fbdf83bd30"),
    IMG("photo-1571175443880-49e1d25b2bc5"),
  ],
  cleaning: [
    IMG("photo-1581578731548-c64695cc6952"),
    IMG("photo-1527515637462-cff94eecc1ac"),
    IMG("photo-1558317374-067fb5f30001"),
    IMG("photo-1600585152220-90363fe7e115"),
  ],
  plumbing: [
    IMG("photo-1585704032915-c3400ca199e7"),
    IMG("photo-1607472586893-edb57bdc0e39"),
    IMG("photo-1552321554-5fefe8c9ef14"),
    IMG("photo-1584622650111-993a426fbf0a"),
  ],
  electrical: [
    IMG("photo-1621905251189-08b45d6a269e"),
    IMG("photo-1558618666-fcd25c85cd64"),
    IMG("photo-1565814329452-e1efa11c5b89"),
    IMG("photo-1513506003901-1e6a229e2d15"),
  ],
  painting: [
    IMG("photo-1562259949-e8e7689d7828"),
    IMG("photo-1589939705384-5185137a7f0f"),
    IMG("photo-1572981779307-38b8cabb2407"),
    IMG("photo-1595814433015-e6f5ce69614e"),
  ],
};

const DOC_URL = "https://res.cloudinary.com/demo/image/upload/v1/sample.pdf";
const AREAS = ["Banani", "Gulshan", "Dhanmondi", "Uttara", "Mirpur", "Bashundhara", "Mohammadpur", "Baridhara", "Badda", "Mohakhali"];
const CITIES = ["Dhaka", "Chattogram", "Sylhet", "Gazipur", "Rajshahi"];

const EXTRA_CUSTOMERS = [
  "Arif Hossain", "Nusrat Jahan", "Kamrul Islam", "Tasnim Tabassum", "Sajidul Karim",
  "Mehedi Hasan", "Sabina Yasmin", "Tariqul Alam", "Roksana Parvin", "Foysal Ahmed",
  "Maliha Chowdhury", "Zahirul Haque", "Nafisa Anjum", "Shafiqul Islam", "Rubina Akter",
  "Asif Mahmud", "Samira Sultana", "Jubayer Hossain", "Dilruba Khanam", "Rakibul Hasan",
  "Sadia Afrin", "Mizanur Rahman", "Tanjina Akter", "Habibur Rahman", "Nadia Sultana",
  "Ashraful Alam", "Farzana Yasmin", "Naimur Rahman", "Sharmin Akter", "Sohel Rana",
  "Tahmina Khatun", "Rezaul Karim", "Rumana Islam", "Saiful Islam", "Mitu Akter",
  "Rashedul Islam", "Jannatul Ferdous", "Monirul Islam", "Lamia Rahman", "Hasibul Hasan",
];

const EXTRA_PROVIDERS = [
  { name: "Metro Cool Care", cat: "appliances" },
  { name: "Prime Appliance Fix", cat: "appliances" },
  { name: "Dhaka Frost Tech", cat: "appliances" },
  { name: "ChillAir Engineering", cat: "appliances" },
  { name: "SmartHome Appliances", cat: "appliances" },
  { name: "PureShine Cleaning", cat: "cleaning" },
  { name: "FreshSpace Home Care", cat: "cleaning" },
  { name: "UrbanMaid Services", cat: "cleaning" },
  { name: "CrystalClean Dhaka", cat: "cleaning" },
  { name: "EcoScrub Professionals", cat: "cleaning" },
  { name: "AquaFlow Plumbing", cat: "plumbing" },
  { name: "PipeMaster Dhaka", cat: "plumbing" },
  { name: "RapidLeak Solutions", cat: "plumbing" },
  { name: "CityDrain Experts", cat: "plumbing" },
  { name: "SafePipe Technicians", cat: "plumbing" },
  { name: "PowerGrid Electric", cat: "electrical" },
  { name: "SparkSafe Solutions", cat: "electrical" },
  { name: "BrightLine Electrical", cat: "electrical" },
  { name: "MetroVolt Care", cat: "electrical" },
  { name: "WirePro Engineers", cat: "electrical" },
  { name: "Apex Wall Studio", cat: "painting" },
  { name: "RoyalCoat Painters", cat: "painting" },
  { name: "BrushCraft Dhaka", cat: "painting" },
  { name: "TrueTone Interiors", cat: "painting" },
  { name: "FinishPro Painters", cat: "painting" },
  { name: "ComfortZone AC", cat: "appliances" },
  { name: "AirTech Bangladesh", cat: "appliances" },
  { name: "Spotless Living", cat: "cleaning" },
  { name: "TidyNest Services", cat: "cleaning" },
  { name: "ProFix Plumbing", cat: "plumbing" },
  { name: "HydroCare BD", cat: "plumbing" },
  { name: "ElectroCare Dhaka", cat: "electrical" },
  { name: "VoltGuard Services", cat: "electrical" },
  { name: "AuraPaint Studio", cat: "painting" },
  { name: "ChromaWalls BD", cat: "painting" },
  { name: "Apex Home Solutions", cat: "appliances" },
  { name: "GreenClean Co.", cat: "cleaning" },
  { name: "FlowLine Plumbers", cat: "plumbing" },
  { name: "CurrentPro Electric", cat: "electrical" },
  { name: "SilkFinish Painters", cat: "painting" },
  { name: "QuickCool Technicians", cat: "appliances" },
  { name: "DeepCare Hygiene", cat: "cleaning" },
  { name: "SealTight Plumbing", cat: "plumbing" },
  { name: "BrightSpark BD", cat: "electrical" },
  { name: "WallCraft Masters", cat: "painting" },
];

const SERVICE_TITLES: Record<string, string[]> = {
  appliances: ["Split AC Master Service", "Inverter AC PCB Repair", "Double-Door Fridge Gas Refill", "Front-Load Washer Servicing", "Microwave & Oven Repair"],
  cleaning: ["Full Apartment Deep Clean", "Kitchen Degreasing & Sanitizing", "3-Seater Sofa Steam Clean", "Move-In / Move-Out Cleaning", "Bathroom Descaling Package"],
  plumbing: ["Concealed Pipe Leak Fix", "Kitchen Sink Drain Unclog", "Overhead Tank Cleaning", "Geyser & Water Line Setup", "Basin & Mixer Tap Install"],
  electrical: ["Full Distribution Board Upgrade", "IPS & Inverter Wiring Setup", "Chandelier & Spot Light Install", "Short-Circuit Fault Diagnosis", "AC Power Point & Breaker Setup"],
  painting: ["2-Bedroom Interior Repaint", "Damp Wall Treatment & Putty", "Luxury Matte Wall Finish", "Door & Grill Enamel Painting", "Ceiling & Cornice Touch-Up"],
};

export async function seedExpanded(demoPassword: string) {
  const demoHash = await bcrypt.hash(demoPassword, 12);
  const categories = await prisma.category.findMany({ include: { subCategories: { orderBy: { sortOrder: "asc" } } } });
  const catBySlug = new Map(categories.map((c) => [c.slug, c]));
  const admin = await prisma.account.findFirst({ where: { role: "ADMIN", deletedAt: null }, select: { id: true, name: true } });

  // 1. Update existing seeded accounts with avatars & ensure 50 total customers
  const existingCustomers = await prisma.account.findMany({ where: { role: "CUSTOMER" }, orderBy: { createdAt: "asc" }, select: { id: true, avatarUrl: true } });
  for (const [i, c] of existingCustomers.entries()) {
    if (!c.avatarUrl) {
      await prisma.account.update({ where: { id: c.id }, data: { avatarUrl: AVATARS[i % AVATARS.length], emailVerifiedAt: new Date() } });
    }
  }

  for (const [i, name] of EXTRA_CUSTOMERS.entries()) {
    const idx = i + 11;
    const email = `customer${idx}@example.com`;
    const account = await prisma.account.upsert({
      where: { email },
      update: {},
      create: {
        name,
        email,
        password: demoHash,
        role: "CUSTOMER",
        phone: `+880 17${String(20000000 + idx * 491).slice(0, 8)}`,
        avatarUrl: AVATARS[idx % AVATARS.length],
        emailVerifiedAt: new Date(),
        status: idx % 19 === 0 ? "SUSPENDED" : idx % 17 === 0 ? "INACTIVE" : "ACTIVE",
      },
    });
    if ((await prisma.address.count({ where: { accountId: account.id } })) === 0) {
      await prisma.address.create({
        data: {
          accountId: account.id,
          label: "Home",
          line1: `House ${12 + idx}, Road ${(idx % 15) + 1}`,
          area: AREAS[idx % AREAS.length],
          city: CITIES[idx % CITIES.length],
          isDefault: true,
        },
      });
    }
  }

  // 2. Ensure existing providers have avatars, logos, covers & verification docs + add 45 more (total 50)
  const existingProviders = await prisma.account.findMany({
    where: { role: "PROVIDER" },
    include: { businessProfile: { include: { documents: true } } },
  });
  for (const [i, p] of existingProviders.entries()) {
    if (!p.avatarUrl) {
      await prisma.account.update({ where: { id: p.id }, data: { avatarUrl: AVATARS[i % AVATARS.length], emailVerifiedAt: new Date() } });
    }
    if (p.businessProfile) {
      const bp = p.businessProfile;
      if (!bp.logoUrl || !bp.coverUrl) {
        await prisma.businessProfile.update({
          where: { id: bp.id },
          data: {
            logoUrl: bp.logoUrl || AVATARS[(i + 2) % AVATARS.length],
            coverUrl: bp.coverUrl || COVERS[i % COVERS.length],
            businessType: i % 2 === 0 ? "COMPANY" : "INDIVIDUAL",
            employees: i % 2 === 0 ? 6 + (i % 10) : 1,
            experienceYears: 3 + (i % 8),
            serviceAreas: [AREAS[i % AREAS.length]!, AREAS[(i + 1) % AREAS.length]!],
            nidNumber: bp.nidNumber || `1990${100000 + i}`,
            tradeLicenseNumber: bp.tradeLicenseNumber || `TRAD/DNCC/${20200 + i}`,
          },
        });
      }
      if (bp.documents.length === 0) {
        await prisma.businessDocument.createMany({
          data: [
            { businessId: bp.id, type: "NID", fileUrl: DOC_URL, publicId: `seed/doc-nid-${bp.id}`, fileName: "national-id.pdf", mimeType: "application/pdf", size: 245000, status: "APPROVED" },
            { businessId: bp.id, type: "TRADE_LICENSE", fileUrl: DOC_URL, publicId: `seed/doc-tl-${bp.id}`, fileName: "trade-license.pdf", mimeType: "application/pdf", size: 412000, status: "APPROVED" },
          ],
        });
      }
    }
  }

  for (const [i, p] of EXTRA_PROVIDERS.entries()) {
    const idx = i + 6;
    const email = `provider${idx}@example.com`;
    const account = await prisma.account.upsert({
      where: { email },
      update: {},
      create: {
        name: p.name,
        email,
        password: demoHash,
        role: "PROVIDER",
        phone: `+880 18${String(30000000 + idx * 523).slice(0, 8)}`,
        avatarUrl: AVATARS[idx % AVATARS.length],
        emailVerifiedAt: new Date(),
        status: "ACTIVE",
      },
    });
    const existingBiz = await prisma.businessProfile.findUnique({ where: { accountId: account.id }, select: { id: true } });
    if (!existingBiz) {
      const cat = catBySlug.get(p.cat);
      const status = idx > 46 ? "REJECTED" : idx > 40 ? "PENDING" : idx === 39 ? "SUSPENDED" : "VERIFIED";
      const docStatus: "APPROVED" | "REJECTED" | "PENDING" = status === "VERIFIED" ? "APPROVED" : status === "REJECTED" ? "REJECTED" : "PENDING";
      const bp = await prisma.businessProfile.create({
        data: {
          accountId: account.id,
          businessType: idx % 2 === 0 ? "COMPANY" : "INDIVIDUAL",
          businessName: p.name,
          description: `<p>${p.name} provides certified, reliable home and office services across ${AREAS[idx % AREAS.length]} and nearby areas.</p>`,
          phone: account.phone!,
          address: `House ${20 + idx}, Road ${(idx % 12) + 1}, ${AREAS[idx % AREAS.length]}, Dhaka`,
          city: CITIES[idx % CITIES.length],
          categoryId: cat?.id ?? null,
          employees: idx % 2 === 0 ? 4 + (idx % 12) : 1,
          experienceYears: 2 + (idx % 10),
          nidNumber: `1992${200000 + idx}`,
          tradeLicenseNumber: `TRAD/DNCC/${30000 + idx}`,
          logoUrl: AVATARS[(idx + 3) % AVATARS.length],
          coverUrl: COVERS[idx % COVERS.length],
          serviceAreas: [AREAS[idx % AREAS.length]!, AREAS[(idx + 2) % AREAS.length]!],
          status,
          verifiedAt: status === "VERIFIED" ? new Date(Date.now() - idx * 86_400_000) : null,
        },
      });
      await prisma.businessDocument.createMany({
        data: [
          { businessId: bp.id, type: "NID", fileUrl: DOC_URL, publicId: `seed/nid-${idx}`, fileName: `nid-${idx}.pdf`, mimeType: "application/pdf", size: 215000, status: docStatus },
          { businessId: bp.id, type: "TRADE_LICENSE", fileUrl: DOC_URL, publicId: `seed/tl-${idx}`, fileName: `trade-license-${idx}.pdf`, mimeType: "application/pdf", size: 390000, status: docStatus },
          ...(idx % 3 === 0 ? [{ businessId: bp.id, type: "TIN" as const, fileUrl: DOC_URL, publicId: `seed/tin-${idx}`, fileName: `tin-${idx}.pdf`, mimeType: "application/pdf", size: 185000, status: docStatus }] : []),
        ],
      });
      await prisma.verificationEvent.create({
        data: {
          businessId: bp.id,
          title: status === "VERIFIED" ? "Verified" : status === "PENDING" ? "Submitted for review" : status === "REJECTED" ? "Verification rejected" : "Suspended",
          byName: status === "PENDING" ? p.name : "System (seed)",
          note: status === "REJECTED" ? "<p>Trade license scan was blurry. Please re-upload a clear copy.</p>" : "<p>Seeded verification status.</p>",
          tone: status === "VERIFIED" ? "SUCCESS" : status === "PENDING" ? "INFO" : "DANGER",
        },
      });
    }
  }

  const allCustomers = await prisma.account.findMany({
    where: { role: "CUSTOMER", status: "ACTIVE", deletedAt: null },
    include: { addresses: { take: 1 } },
    orderBy: { createdAt: "asc" },
  });
  const verifiedBusinesses = await prisma.businessProfile.findMany({
    where: { status: "VERIFIED" },
    include: { account: { select: { id: true, name: true, email: true } } },
    orderBy: { createAt: "asc" },
  });

  // 3. Ensure at least 50 Services across verified providers
  const currentServiceCount = await prisma.service.count({ where: { deletedAt: null } });
  if (currentServiceCount < 50 && verifiedBusinesses.length > 0) {
    const needed = 50 - currentServiceCount;
    const slugs = Object.keys(SERVICE_TITLES);
    for (let i = 0; i < needed; i++) {
      const catSlug = slugs[i % slugs.length]!;
      const cat = catBySlug.get(catSlug);
      const bp = verifiedBusinesses[i % verifiedBusinesses.length]!;
      const titlePool = SERVICE_TITLES[catSlug]!;
      const title = `${titlePool[i % titlePool.length]} #${i + 1}`;
      if (!cat || (await prisma.service.findFirst({ where: { providerId: bp.accountId, title }, select: { id: true } }))) continue;
      const photos = SERVICE_PHOTOS[catSlug]!;
      const status = i >= needed - 4 ? "PENDING_APPROVAL" : i === needed - 5 ? "DRAFT" : "PUBLISHED";
      await prisma.service.create({
        data: {
          providerId: bp.accountId,
          title,
          description: `<p>Professional ${title.toLowerCase()} delivered by ${bp.businessName} with genuine parts and quality guarantee.</p>`,
          price: 25 + ((i * 7) % 140),
          duration: 60 + ((i % 4) * 30),
          status,
          isFeatured: i % 5 === 0,
          categoryId: cat.id,
          subCategoryId: cat.subCategories[i % Math.max(1, cat.subCategories.length)]?.id,
          images: {
            create: [
              { url: photos[i % photos.length]!, publicId: `seed/svc-${i}-0`, sortOrder: 0 },
              { url: photos[(i + 1) % photos.length]!, publicId: `seed/svc-${i}-1`, sortOrder: 1 },
            ],
          },
          highlights: {
            create: [
              { type: "INCLUDED", text: "Trained technician visit & inspection", sortOrder: 0 },
              { type: "INCLUDED", text: "7-day service warranty", sortOrder: 1 },
              { type: "EXCLUDED", text: "Major replacement spare parts", sortOrder: 2 },
              { type: "FEATURE", text: "Same-day scheduling available", sortOrder: 3 },
            ],
          },
        },
      });
    }
  }

  const publishedServices = await prisma.service.findMany({
    where: { status: "PUBLISHED", deletedAt: null },
    select: { id: true, title: true, providerId: true, price: true, duration: true },
  });

  // 4. Create Orders ORD-9011 .. ORD-9055 (total 55 orders)
  const tz = SETTING_DEFAULTS.general.timezone;
  const statuses = ["COMPLETED", "COMPLETED", "COMPLETED", "CONFIRMED", "PENDING", "IN_PROGRESS", "CANCELLED"] as const;
  for (let n = 9011; n <= 9055; n++) {
    const number = `ORD-${n}`;
    if (await prisma.order.findUnique({ where: { number }, select: { id: true } })) continue;
    const customer = allCustomers[n % allCustomers.length];
    const service = publishedServices[n % publishedServices.length];
    const address = customer?.addresses[0];
    if (!customer || !service || !address) continue;

    const status = statuses[n % statuses.length]!;
    const dayOffset = status === "PENDING" || status === "CONFIRMED" ? (n % 10) + 1 : -((n % 25) + 1);
    const hour = 9 + (n % 9);
    const duration = service.duration ?? 60;
    const date = addDays(localParts(new Date(), tz).date, dayOffset);
    const start = zonedToUtc(date, hhmmOf(hour * 60), tz);
    const end = new Date(start.getTime() + duration * 60_000);
    const price = Number(service.price);
    const fee = SETTING_DEFAULTS.commission.platformFee;
    const paid = status === "COMPLETED" || status === "IN_PROGRESS" || (status === "CONFIRMED" && n % 2 === 0);

    await prisma.order.create({
      data: {
        number,
        customerId: customer.id,
        serviceId: service.id,
        providerId: service.providerId,
        status,
        scheduledAt: start,
        endsAt: end,
        slot: `${hhmmOf(hour * 60)} – ${hhmmOf(hour * 60 + duration)}`,
        durationMinutes: duration,
        addressId: address.id,
        addressSnapshot: { label: address.label, line1: address.line1, area: address.area, city: address.city },
        notes: "Please call 15 minutes before arrival.",
        amount: price,
        platformFee: fee,
        total: price + fee,
        paymentStatus: paid ? "PAID" : "UNPAID",
        paymentMethod: paid ? (n % 3 === 0 ? "BKASH" : "CARD") : undefined,
        startedAt: status === "IN_PROGRESS" || status === "COMPLETED" ? new Date(start.getTime()) : undefined,
        completedAt: status === "COMPLETED" ? new Date(end.getTime()) : undefined,
        cancelledAt: status === "CANCELLED" ? new Date() : undefined,
        cancelledBy: status === "CANCELLED" ? "CUSTOMER" : undefined,
        cancelReason: status === "CANCELLED" ? "Schedule conflict, need another day." : undefined,
        events: {
          create: [
            { type: "created", title: "Order placed", actorName: customer.name, actorRole: "CUSTOMER", toStatus: "PENDING" },
            ...(status !== "PENDING" && status !== "CANCELLED"
              ? [{ type: "confirmed", title: "Accepted by provider", actorName: "Provider", actorRole: "PROVIDER" as const, fromStatus: "PENDING" as const, toStatus: "CONFIRMED" as const }]
              : []),
            ...(status === "COMPLETED"
              ? [{ type: "completed", title: "Marked as completed", actorName: "Provider", actorRole: "PROVIDER" as const, fromStatus: "IN_PROGRESS" as const, toStatus: "COMPLETED" as const }]
              : []),
          ],
        },
      },
    });
  }

  // 5. Payments & Refunds for seeded paid orders
  const { currency } = SETTING_DEFAULTS.general;
  const paidOrders = await prisma.order.findMany({
    where: { number: { startsWith: "ORD-90" }, paymentStatus: "PAID", payments: { none: {} } },
    select: { id: true, number: true, customerId: true, providerId: true, total: true, paymentMethod: true, status: true },
  });
  let refundSeeded = await prisma.refund.count();
  for (const o of paidOrders) {
    await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.create({
        data: {
          orderId: o.id,
          customerId: o.customerId,
          providerId: o.providerId,
          method: o.paymentMethod === "BKASH" ? "BKASH" : "CARD",
          gateway: "sandbox",
          currency,
          amount: o.total,
        },
      });
      await recognizePayment(tx, payment.id, { gatewayRef: `SEED-${o.number}`, fee: 0 });
      if (refundSeeded < 15 && o.status === "COMPLETED") {
        const paid = await tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
        const rf = await createRefundRow(tx, paid, {
          amountCents: Math.floor(refundableCents(paid) / 2),
          reason: "<p>Minor finishing issue reported by customer.</p>",
          byId: o.customerId,
          byRole: "CUSTOMER",
        });
        if (refundSeeded % 3 === 0) {
          const txId = await applyRefund(tx, payment.id, rf.id, Math.floor(refundableCents(paid) / 2));
          await tx.refund.update({ where: { id: rf.id }, data: { status: "PROCESSED", processedAt: new Date(), decidedAt: new Date(), decisionNote: "Approved partial refund.", gatewayRef: `SEED-RF-${o.number}`, ledgerTransactionId: txId } });
        } else if (refundSeeded % 3 === 1) {
          await tx.refund.update({ where: { id: rf.id }, data: { status: "REJECTED", decidedAt: new Date(), decisionNote: "Provider resolved the issue on re-visit." } });
        }
        refundSeeded++;
      }
    });
  }

  // 6. Reviews up to 50 total
  const reviewCount = await prisma.review.count();
  if (reviewCount < 50) {
    const completedWithoutReview = await prisma.order.findMany({
      where: { status: "COMPLETED", review: null },
      take: 50 - reviewCount,
      select: { id: true, customerId: true, serviceId: true, providerId: true },
    });
    const reviewTexts = [
      "Very punctual and thorough work. Everything works smoothly now.",
      "Clean execution and polite technician. Fair pricing as quoted.",
      "Quick diagnosis and neat finishing. Highly recommended.",
      "Arrived on time and explained every step clearly before starting.",
      "Good overall experience, would definitely book again.",
    ];
    for (const [i, o] of completedWithoutReview.entries()) {
      const bp = await prisma.businessProfile.findUnique({ where: { accountId: o.providerId }, select: { id: true } });
      const rating = i % 7 === 0 ? 3 : i % 3 === 0 ? 4 : 5;
      const rev = await prisma.review.create({
        data: {
          orderId: o.id,
          customerId: o.customerId,
          serviceId: o.serviceId,
          providerId: o.providerId,
          businessId: bp?.id ?? null,
          rating,
          text: reviewTexts[i % reviewTexts.length]!,
          status: i === 2 ? "FLAGGED" : "VISIBLE",
          flaggedReason: i === 2 ? "Contains flagged keyword check (seeded)" : null,
        },
      });
      if (i % 2 === 0) {
        await prisma.reviewReply.create({ data: { reviewId: rev.id, authorId: o.providerId, text: "Thank you for choosing us! Happy to help anytime." } });
      }
    }
    const allTargets = await prisma.review.findMany({ distinct: ["serviceId"], select: { serviceId: true, businessId: true } });
    for (const r of allTargets) {
      await prisma.$transaction(async (tx) => {
        await lockRatingTargets(tx, r.serviceId, r.businessId);
        await recalcRatings(tx, r.serviceId, r.businessId);
      });
    }
  }

  // 7. 50 Service Requests + Offers
  const catNames = categories.map((c) => c.name);
  for (let i = 1; i <= 50; i++) {
    const number = `SR-${5000 + i}`;
    if (await prisma.serviceRequest.findUnique({ where: { number }, select: { id: true } })) continue;
    const customer = allCustomers[i % allCustomers.length];
    if (!customer) continue;
    const catName = catNames[i % Math.max(1, catNames.length)] ?? "Appliances";
    const status = i > 42 ? "CANCELLED" : i > 35 ? "ACCEPTED" : "OPEN";
    const sr = await prisma.serviceRequest.create({
      data: {
        number,
        customerId: customer.id,
        title: `Need ${catName} expert in ${AREAS[i % AREAS.length]} (#${i})`,
        categoryName: catName,
        description: `Looking for a reliable ${catName.toLowerCase()} specialist for urgent home work in ${AREAS[i % AREAS.length]}.`,
        area: AREAS[i % AREAS.length]!,
        addressId: customer.addresses[0]?.id ?? null,
        preferredDate: new Date(Date.now() + ((i % 7) + 1) * 86_400_000),
        budget: 40 + (i % 10) * 15,
        urgency: i % 3 === 0 ? "URGENT" : "FLEXIBLE",
        status,
        expiresAt: new Date(Date.now() + 14 * 86_400_000),
      },
    });
    const offerProvider = verifiedBusinesses[i % verifiedBusinesses.length];
    if (offerProvider) {
      await prisma.serviceRequestOffer.create({
        data: {
          requestId: sr.id,
          providerId: offerProvider.accountId,
          price: 35 + (i % 8) * 12,
          durationMinutes: 90,
          estimatedDate: new Date(Date.now() + 2 * 86_400_000),
          message: `Hi! ${offerProvider.businessName} can complete this cleanly with warranty.`,
          status: status === "ACCEPTED" ? "ACCEPTED" : "PENDING",
        },
      });
    }
  }

  // 8. 50 Support Tickets & 25 Disputes
  const currentTickets = await prisma.ticket.count();
  if (currentTickets < 50) {
    const ticketStatuses = ["OPEN", "IN_REVIEW", "RESOLVED", "CLOSED"] as const;
    const priorities = ["LOW", "MEDIUM", "HIGH", "URGENT"] as const;
    for (let i = currentTickets; i < 50; i++) {
      const isProv = i % 3 === 0;
      const requester = isProv ? verifiedBusinesses[i % verifiedBusinesses.length]?.account : allCustomers[i % allCustomers.length];
      if (!requester) continue;
      const status = ticketStatuses[i % ticketStatuses.length]!;
      await prisma.ticket.create({
        data: {
          requesterId: requester.id,
          requesterRole: isProv ? "PROVIDER" : "CUSTOMER",
          category: isProv ? "Payout & billing" : "Booking issue",
          subject: `Support inquiry #${i + 1} regarding ${isProv ? "settlement timing" : "booking schedule"}`,
          priority: priorities[i % priorities.length]!,
          status,
          assigneeId: admin?.id ?? null,
          slaDueAt: new Date(Date.now() + 48 * 3_600_000),
          awaitingStaff: status === "OPEN" || status === "IN_REVIEW",
          resolvedAt: status === "RESOLVED" || status === "CLOSED" ? new Date() : null,
          closedAt: status === "CLOSED" ? new Date() : null,
          messages: {
            create: [
              { authorId: requester.id, authorRole: isProv ? "PROVIDER" : "CUSTOMER", authorName: requester.name, body: "<p>Hello team, could you please check this and update me?</p>" },
              ...(status !== "OPEN" && admin
                ? [{ authorId: admin.id, authorRole: "ADMIN" as const, authorName: admin.name, body: "<p>We have reviewed your request and updated the record.</p>" }]
                : []),
            ],
          },
        },
      });
    }
  }

  const currentDisputes = await prisma.dispute.count();
  if (currentDisputes < 25) {
    const candidateOrders = await prisma.order.findMany({
      where: { dispute: null, status: { in: ["COMPLETED", "CANCELLED", "IN_PROGRESS"] } },
      take: 25 - currentDisputes,
      select: { id: true, customerId: true, providerId: true, total: true },
    });
    const reasons = ["LATE_ARRIVAL", "POOR_QUALITY", "OVERCHARGE", "DAMAGE", "OTHER"] as const;
    const dStatuses = ["OPEN", "UNDER_REVIEW", "ESCALATED", "RESOLVED"] as const;
    for (const [i, o] of candidateOrders.entries()) {
      const status = dStatuses[i % dStatuses.length]!;
      await prisma.dispute.create({
        data: {
          orderId: o.id,
          customerId: o.customerId,
          providerId: o.providerId,
          raisedById: o.customerId,
          raisedByRole: "CUSTOMER",
          reason: reasons[i % reasons.length]!,
          description: "<p>Customer requested review of the service quality and final charges.</p>",
          status,
          priority: status === "ESCALATED" ? "HIGH" : "MEDIUM",
          amount: o.total,
          assigneeId: admin?.id ?? null,
          slaDueAt: new Date(Date.now() + 72 * 3_600_000),
          resolution: status === "RESOLVED" ? "DISMISS" : null,
          resolutionNote: status === "RESOLVED" ? "<p>Reviewed evidence from both sides and closed.</p>" : null,
          resolvedAt: status === "RESOLVED" ? new Date() : null,
          events: { create: [{ type: "opened", label: "Dispute opened by customer", actorName: "Customer" }] },
          messages: { create: [{ authorId: o.customerId, authorRole: "CUSTOMER", authorName: "Customer", body: "<p>Please review the attached details.</p>" }] },
        },
      });
    }
  }

  // 9. 50 Provider Staff Members, 25 Job Posts & 50 Job Applications
  const companyBusinesses = verifiedBusinesses.filter((b) => b.businessType === "COMPANY");
  const staffCount = await prisma.staffMember.count();
  if (staffCount < 50 && companyBusinesses.length > 0) {
    const roles = ["TECHNICIAN", "CLEANER", "PLUMBER", "ELECTRICIAN", "PAINTER", "MANAGER"] as const;
    for (let i = staffCount; i < 50; i++) {
      const bp = companyBusinesses[i % companyBusinesses.length]!;
      await prisma.staffMember.create({
        data: {
          businessId: bp.id,
          name: `Staff Member ${i + 1}`,
          role: roles[i % roles.length]!,
          skills: ["Inspection", "Repair", "Customer Care"],
          phone: `+880 19${String(40000000 + i * 313).slice(0, 8)}`,
          email: `staff${i + 1}@example.com`,
          status: i % 10 === 0 ? "ON_LEAVE" : "ACTIVE",
          payType: i % 2 === 0 ? "FIXED_MONTHLY" : "PER_JOB",
          payAmount: i % 2 === 0 ? 18000 + (i % 5) * 2000 : 500,
          avatarUrl: AVATARS[i % AVATARS.length],
        },
      });
    }
  }

  const jobCount = await prisma.staffJobPost.count();
  if (jobCount < 25 && companyBusinesses.length > 0) {
    const roles = ["TECHNICIAN", "CLEANER", "PLUMBER", "ELECTRICIAN", "PAINTER"] as const;
    for (let i = jobCount; i < 25; i++) {
      const bp = companyBusinesses[i % companyBusinesses.length]!;
      const post = await prisma.staffJobPost.create({
        data: {
          businessId: bp.id,
          title: `Hiring Experienced ${roles[i % roles.length]} — ${bp.businessName}`,
          role: roles[i % roles.length]!,
          skills: ["Field Experience", "Punctual", "Safety Certified"],
          description: `Join ${bp.businessName} for full-time service jobs across ${AREAS[i % AREAS.length]}.`,
          requirements: "Minimum 1 year hands-on experience and valid NID.",
          workAreas: [AREAS[i % AREAS.length]!, AREAS[(i + 1) % AREAS.length]!],
          payType: "FIXED_MONTHLY",
          payAmount: 20000 + (i % 4) * 3000,
          openings: 2 + (i % 3),
          status: i > 20 ? "PAUSED" : "OPEN",
        },
      });
      await prisma.staffJobApplication.createMany({
        data: [
          {
            jobPostId: post.id,
            applicantName: `Applicant ${i * 2 + 1}`,
            phone: `+880 16${String(50000000 + i * 211).slice(0, 8)}`,
            email: `applicant${i * 2 + 1}@example.com`,
            experienceYears: 2 + (i % 4),
            workAreas: [AREAS[i % AREAS.length]!],
            skills: ["Field Experience"],
            nidNumber: `1995${400000 + i}`,
            coverNote: "Experienced technician ready to start immediately.",
            status: i % 3 === 0 ? "SHORTLISTED" : "PENDING",
          },
          {
            jobPostId: post.id,
            applicantName: `Applicant ${i * 2 + 2}`,
            phone: `+880 16${String(60000000 + i * 211).slice(0, 8)}`,
            email: `applicant${i * 2 + 2}@example.com`,
            experienceYears: 1 + (i % 3),
            workAreas: [AREAS[(i + 1) % AREAS.length]!],
            skills: ["Safety Certified"],
            nidNumber: `1996${500000 + i}`,
            coverNote: "Looking for a stable full-time role.",
            status: "PENDING",
          },
        ],
      });
    }
  }

  // 10. 50 Favorites, 30 Chat Conversations, 50 Notifications & 10 Broadcasts
  const favCount = await prisma.favorite.count();
  if (favCount < 50 && allCustomers.length > 0 && publishedServices.length > 0) {
    let added = favCount;
    for (let i = 0; i < 100 && added < 50; i++) {
      const c = allCustomers[i % allCustomers.length]!;
      const s = publishedServices[(i * 3) % publishedServices.length]!;
      const exists = await prisma.favorite.findUnique({ where: { customerId_serviceId: { customerId: c.id, serviceId: s.id } }, select: { id: true } });
      if (!exists) {
        await prisma.favorite.create({ data: { customerId: c.id, serviceId: s.id } });
        added++;
      }
    }
  }

  const convCount = await prisma.conversation.count();
  if (convCount < 30 && allCustomers.length > 0 && verifiedBusinesses.length > 0) {
    let added = convCount;
    for (let i = 0; i < 60 && added < 30; i++) {
      const c = allCustomers[i % allCustomers.length]!;
      const p = verifiedBusinesses[(i * 2) % verifiedBusinesses.length]!;
      const exists = await prisma.conversation.findUnique({ where: { customerId_providerId: { customerId: c.id, providerId: p.accountId } }, select: { id: true } });
      if (!exists) {
        const preview = "Yes, our technician will reach you at 10:00 AM.";
        await prisma.conversation.create({
          data: {
            customerId: c.id,
            providerId: p.accountId,
            lastMessageAt: new Date(),
            lastMessagePreview: preview,
            lastSenderId: p.accountId,
            messages: {
              create: [
                { senderId: c.id, body: "Hi, is the morning slot still available tomorrow?" },
                { senderId: p.accountId, body: preview },
              ],
            },
          },
        });
        added++;
      }
    }
  }

  const notifCount = await prisma.notification.count();
  if (notifCount < 50 && allCustomers.length > 0) {
    for (let i = notifCount; i < 50; i++) {
      const isProv = i % 2 === 1 && verifiedBusinesses.length > 0;
      const user = isProv ? verifiedBusinesses[i % verifiedBusinesses.length]!.account : allCustomers[i % allCustomers.length]!;
      await prisma.notification.create({
        data: {
          userId: user.id,
          type: i % 3 === 0 ? "BOOKING" : i % 3 === 1 ? "PAYMENT" : "SYSTEM",
          title: isProv ? `New booking update #${i + 1}` : `Booking reminder #${i + 1}`,
          body: isProv ? "Check your provider dashboard for the latest schedule update." : "Your upcoming service booking is on schedule.",
          href: isProv ? "/provider/p_orders" : "/account/my-orders",
          event: `seed.notif.${i + 1}`,
          readAt: i % 3 === 0 ? new Date() : null,
        },
      });
    }
  }

  const broadcastCount = await prisma.broadcast.count();
  if (broadcastCount < 10 && admin) {
    for (let i = broadcastCount; i < 10; i++) {
      await prisma.broadcast.create({
        data: {
          title: `Platform Update #${i + 1}: Improved Booking & Support`,
          body: "We have rolled out faster scheduling and improved support response times across Dhaka.",
          href: "/services",
          audience: i % 3 === 0 ? "ALL" : i % 3 === 1 ? "CUSTOMERS" : "PROVIDERS",
          channels: ["in_app"],
          recipientCount: 50,
          createdById: admin.id,
        },
      });
    }
  }
}
