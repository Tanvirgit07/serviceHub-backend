-- Add Stripe Connect fields to BusinessProfile
ALTER TABLE "BusinessProfile"
  ADD COLUMN IF NOT EXISTS "stripeAccountId" TEXT,
  ADD COLUMN IF NOT EXISTS "stripeOnboarded" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS "BusinessProfile_stripeAccountId_key" ON "BusinessProfile"("stripeAccountId");
