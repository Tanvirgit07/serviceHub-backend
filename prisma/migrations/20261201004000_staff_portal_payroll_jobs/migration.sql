-- AlterEnum: Role
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'STAFF';

-- AlterEnum: StaffRole
ALTER TYPE "StaffRole" ADD VALUE IF NOT EXISTS 'PLUMBER';
ALTER TYPE "StaffRole" ADD VALUE IF NOT EXISTS 'ELECTRICIAN';
ALTER TYPE "StaffRole" ADD VALUE IF NOT EXISTS 'PAINTER';
ALTER TYPE "StaffRole" ADD VALUE IF NOT EXISTS 'CARPENTER';
ALTER TYPE "StaffRole" ADD VALUE IF NOT EXISTS 'APPLIANCE_TECH';
ALTER TYPE "StaffRole" ADD VALUE IF NOT EXISTS 'HELPER';
ALTER TYPE "StaffRole" ADD VALUE IF NOT EXISTS 'SPECIALIST';

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "StaffPayType" AS ENUM ('FIXED_MONTHLY', 'FIXED_DAILY', 'PERCENTAGE', 'PER_JOB');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE "StaffLedgerType" AS ENUM ('EARNING', 'SALARY', 'BONUS', 'PAYOUT', 'ADJUSTMENT');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE "StaffLedgerStatus" AS ENUM ('UNPAID', 'PAID');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE "JobPostStatus" AS ENUM ('OPEN', 'CLOSED', 'PAUSED', 'MODERATED');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE "JobApplicationStatus" AS ENUM ('PENDING', 'SHORTLISTED', 'HIRED', 'REJECTED');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- AlterTable: StaffMember
ALTER TABLE "StaffMember"
  ADD COLUMN IF NOT EXISTS "accountId" TEXT,
  ADD COLUMN IF NOT EXISTS "skills" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "payType" "StaffPayType" NOT NULL DEFAULT 'FIXED_MONTHLY',
  ADD COLUMN IF NOT EXISTS "payAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "inviteToken" TEXT,
  ADD COLUMN IF NOT EXISTS "inviteExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "invitedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "StaffMember_accountId_key" ON "StaffMember"("accountId");
CREATE UNIQUE INDEX IF NOT EXISTS "StaffMember_inviteToken_key" ON "StaffMember"("inviteToken");
CREATE INDEX IF NOT EXISTS "StaffMember_email_idx" ON "StaffMember"("email");

DO $$ BEGIN
  ALTER TABLE "StaffMember" ADD CONSTRAINT "StaffMember_accountId_fkey"
    FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- CreateTable: StaffLedgerEntry
CREATE TABLE IF NOT EXISTS "StaffLedgerEntry" (
  "id" TEXT NOT NULL,
  "staffId" TEXT NOT NULL,
  "businessId" TEXT NOT NULL,
  "orderId" TEXT,
  "orderNumber" TEXT,
  "type" "StaffLedgerType" NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "status" "StaffLedgerStatus" NOT NULL DEFAULT 'UNPAID',
  "note" TEXT NOT NULL DEFAULT '',
  "paidAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "StaffLedgerEntry_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "StaffLedgerEntry_staffId_status_createdAt_idx" ON "StaffLedgerEntry"("staffId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "StaffLedgerEntry_businessId_createdAt_idx" ON "StaffLedgerEntry"("businessId", "createdAt");
CREATE INDEX IF NOT EXISTS "StaffLedgerEntry_orderId_idx" ON "StaffLedgerEntry"("orderId");

DO $$ BEGIN
  ALTER TABLE "StaffLedgerEntry" ADD CONSTRAINT "StaffLedgerEntry_staffId_fkey"
    FOREIGN KEY ("staffId") REFERENCES "StaffMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  ALTER TABLE "StaffLedgerEntry" ADD CONSTRAINT "StaffLedgerEntry_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- CreateTable: StaffJobPost
CREATE TABLE IF NOT EXISTS "StaffJobPost" (
  "id" TEXT NOT NULL,
  "businessId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "role" "StaffRole" NOT NULL DEFAULT 'TECHNICIAN',
  "skills" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "description" TEXT NOT NULL,
  "requirements" TEXT NOT NULL DEFAULT '',
  "workAreas" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "payType" "StaffPayType" NOT NULL DEFAULT 'FIXED_MONTHLY',
  "payAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "openings" INTEGER NOT NULL DEFAULT 1,
  "filledCount" INTEGER NOT NULL DEFAULT 0,
  "status" "JobPostStatus" NOT NULL DEFAULT 'OPEN',
  "moderationNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "StaffJobPost_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "StaffJobPost_status_createdAt_idx" ON "StaffJobPost"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "StaffJobPost_businessId_status_idx" ON "StaffJobPost"("businessId", "status");

DO $$ BEGIN
  ALTER TABLE "StaffJobPost" ADD CONSTRAINT "StaffJobPost_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- CreateTable: StaffJobApplication
CREATE TABLE IF NOT EXISTS "StaffJobApplication" (
  "id" TEXT NOT NULL,
  "jobPostId" TEXT NOT NULL,
  "applicantName" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "experienceYears" INTEGER NOT NULL DEFAULT 0,
  "workAreas" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "skills" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "nidNumber" TEXT,
  "coverNote" TEXT NOT NULL DEFAULT '',
  "resumeUrl" TEXT,
  "status" "JobApplicationStatus" NOT NULL DEFAULT 'PENDING',
  "reviewNote" TEXT,
  "hiredStaffId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "StaffJobApplication_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "StaffJobApplication_jobPostId_email_key" ON "StaffJobApplication"("jobPostId", "email");
CREATE INDEX IF NOT EXISTS "StaffJobApplication_jobPostId_status_createdAt_idx" ON "StaffJobApplication"("jobPostId", "status", "createdAt");

DO $$ BEGIN
  ALTER TABLE "StaffJobApplication" ADD CONSTRAINT "StaffJobApplication_jobPostId_fkey"
    FOREIGN KEY ("jobPostId") REFERENCES "StaffJobPost"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null; END $$;
