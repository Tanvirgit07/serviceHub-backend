-- CreateEnum
CREATE TYPE "FollowUpStatus" AS ENUM ('OPEN', 'DONE');

-- CreateTable
CREATE TABLE "ServiceView" (
    "id" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "viewerKey" TEXT NOT NULL,
    "viewDate" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServiceView_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomerNote" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustomerNote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FollowUp" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "note" TEXT NOT NULL,
    "status" "FollowUpStatus" NOT NULL DEFAULT 'OPEN',
    "doneAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FollowUp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomerTag" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "tag" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomerTag_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ServiceView_providerId_createdAt_idx" ON "ServiceView"("providerId", "createdAt");

-- CreateIndex
CREATE INDEX "ServiceView_serviceId_createdAt_idx" ON "ServiceView"("serviceId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceView_serviceId_viewerKey_viewDate_key" ON "ServiceView"("serviceId", "viewerKey", "viewDate");

-- CreateIndex
CREATE INDEX "CustomerNote_providerId_customerId_createdAt_idx" ON "CustomerNote"("providerId", "customerId", "createdAt");

-- CreateIndex
CREATE INDEX "FollowUp_providerId_status_dueAt_idx" ON "FollowUp"("providerId", "status", "dueAt");

-- CreateIndex
CREATE INDEX "FollowUp_providerId_customerId_idx" ON "FollowUp"("providerId", "customerId");

-- CreateIndex
CREATE INDEX "CustomerTag_providerId_customerId_idx" ON "CustomerTag"("providerId", "customerId");

-- CreateIndex
CREATE UNIQUE INDEX "CustomerTag_providerId_customerId_tag_key" ON "CustomerTag"("providerId", "customerId", "tag");

-- CreateIndex
CREATE INDEX "Order_providerId_createdAt_idx" ON "Order"("providerId", "createdAt");

-- CreateIndex
CREATE INDEX "Order_createdAt_idx" ON "Order"("createdAt");

-- AddForeignKey
ALTER TABLE "ServiceView" ADD CONSTRAINT "ServiceView_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "Service"("id") ON DELETE CASCADE ON UPDATE CASCADE;

