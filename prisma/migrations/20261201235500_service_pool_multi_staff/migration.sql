-- Add service-level staff commission pool % (default 40%)
ALTER TABLE "Service"
  ADD COLUMN IF NOT EXISTS "staffCommissionPercent" DECIMAL(5,2) NOT NULL DEFAULT 40;

-- Create OrderStaffAssignment for multi-staff team assignments (1 Lead + co-workers)
CREATE TABLE IF NOT EXISTS "OrderStaffAssignment" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "staffId" TEXT NOT NULL,
  "isLead" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrderStaffAssignment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "OrderStaffAssignment_orderId_staffId_key" ON "OrderStaffAssignment"("orderId", "staffId");
CREATE INDEX IF NOT EXISTS "OrderStaffAssignment_staffId_orderId_idx" ON "OrderStaffAssignment"("staffId", "orderId");

DO $$ BEGIN
  ALTER TABLE "OrderStaffAssignment" ADD CONSTRAINT "OrderStaffAssignment_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  ALTER TABLE "OrderStaffAssignment" ADD CONSTRAINT "OrderStaffAssignment_staffId_fkey"
    FOREIGN KEY ("staffId") REFERENCES "StaffMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null; END $$;
