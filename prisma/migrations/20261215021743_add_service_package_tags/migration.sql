-- AlterTable
ALTER TABLE "Package" ADD COLUMN     "tags" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "Service" ADD COLUMN     "tags" TEXT[] DEFAULT ARRAY[]::TEXT[];
