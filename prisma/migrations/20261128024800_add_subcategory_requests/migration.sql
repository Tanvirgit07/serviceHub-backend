-- AlterTable
ALTER TABLE "CategoryRequest" ADD COLUMN     "suggestedSubCategories" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "targetCategoryId" TEXT;

-- AddForeignKey
ALTER TABLE "CategoryRequest" ADD CONSTRAINT "CategoryRequest_targetCategoryId_fkey" FOREIGN KEY ("targetCategoryId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE;
