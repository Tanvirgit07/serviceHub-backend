-- Cash on service: completion code (customer proves the job was done and paid) + wrong-code counter
ALTER TABLE "Order" ADD COLUMN "completionCode" TEXT;
ALTER TABLE "Order" ADD COLUMN "completionAttempts" INTEGER NOT NULL DEFAULT 0;
