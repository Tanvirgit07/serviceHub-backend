-- AlterTable
ALTER TABLE "SubCategory" ADD COLUMN     "icon" TEXT;

-- AlterTable
ALTER TABLE "CategoryRequest" ADD COLUMN     "icon" TEXT,
ADD COLUMN     "image" TEXT,
ADD COLUMN     "suggestedItems" JSONB;
