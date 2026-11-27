-- CreateEnum
CREATE TYPE "BusinessType" AS ENUM ('INDIVIDUAL', 'COMPANY');

-- AlterTable
ALTER TABLE "BusinessProfile" ADD COLUMN     "businessType" "BusinessType" NOT NULL DEFAULT 'INDIVIDUAL',
ADD COLUMN     "nidNumber" TEXT,
ADD COLUMN     "tradeLicenseNumber" TEXT;
