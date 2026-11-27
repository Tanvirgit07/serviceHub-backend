import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";

interface GetProviderByIdPayload {
  providerId: string;
}

/**
 * LEGACY endpoints (GET /provider and GET /provider/:id, any signed-in user). The first versions returned whole database rows —
 * e-mail addresses, the internal admin note, unverified businesses and unpublished drafts. They now return exactly what the public
 * pages show (the same rules as GET /providers/:id): verified, active businesses, published services, no e-mail, no internal fields.
 */
const publicProvider = {
  role: "PROVIDER" as const,
  status: "ACTIVE" as const,
  deletedAt: null,
  businessProfile: { is: { status: "VERIFIED" as const } },
};

const select = {
  id: true,
  name: true,
  businessProfile: {
    select: {
      id: true, businessName: true, description: true, phone: true, address: true, city: true, logoUrl: true, coverUrl: true, employees: true, experienceYears: true,
      serviceAreas: true, isAcceptingOrders: true, ratingAvg: true, ratingCount: true, verifiedAt: true,
    },
  },
  services: {
    where: { status: "PUBLISHED" as const, deletedAt: null },
    orderBy: { createAt: "desc" as const },
    take: 50,
    select: { id: true, title: true, description: true, price: true, availability: true },
  },
} satisfies Prisma.AccountSelect;

const getAllProviders = async () =>
  prisma.account.findMany({ where: publicProvider, select, orderBy: { createdAt: "desc" }, take: 100 });

const getProviderById = async (payload: GetProviderByIdPayload) => {
  const provider = await prisma.account.findFirst({ where: { id: payload.providerId, ...publicProvider }, select });
  if (!provider) throw new AppError("Provider not found", 404);
  return provider;
};

export const providerService = {
  getAllProviders,
  getProviderById,
};
