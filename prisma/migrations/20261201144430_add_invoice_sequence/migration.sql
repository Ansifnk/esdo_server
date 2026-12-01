-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "channelPrefix" TEXT,
ADD COLUMN     "seqNumber" INTEGER;

-- Backfill channelPrefix and seqNumber from existing invoiceNumber values
UPDATE "Invoice"
SET
  "channelPrefix" = split_part("invoiceNumber", '_', 1),
  "seqNumber" = substring("invoiceNumber" FROM '^(?:ESDO|esdo)_\d{4}-\d{2}_(\d+)$')::INTEGER
WHERE "invoiceNumber" ~ '^(?:ESDO|esdo)_\d{4}-\d{2}_\d+$';

-- CreateTable
CREATE TABLE "InvoiceSequence" (
    "prefix" TEXT NOT NULL,
    "nextSeq" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InvoiceSequence_pkey" PRIMARY KEY ("prefix")
);

-- Seed initial sequence cursors (ESDO starts at 1000; esdo continues from max or 1700)
INSERT INTO "InvoiceSequence" ("prefix", "nextSeq", "updatedAt")
VALUES
  ('ESDO', 1000, CURRENT_TIMESTAMP),
  (
    'esdo',
    GREATEST(
      1700,
      COALESCE(
        (SELECT MAX("seqNumber") + 1 FROM "Invoice" WHERE "channelPrefix" = 'esdo'),
        1700
      )
    ),
    CURRENT_TIMESTAMP
  )
ON CONFLICT ("prefix") DO NOTHING;

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_channelPrefix_seqNumber_key" ON "Invoice"("channelPrefix", "seqNumber");
