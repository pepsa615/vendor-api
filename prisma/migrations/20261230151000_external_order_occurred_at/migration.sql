-- External partner order business date/time (occurredAt), chosen at
-- generation; today or past only (validated in application code).
-- Additive nullable columns; existing rows backfilled from createdAt.
ALTER TABLE "external_order_batches" ADD COLUMN "occurredAt" TIMESTAMP(3);
ALTER TABLE "orders" ADD COLUMN "occurredAt" TIMESTAMP(3);
ALTER TABLE "vendor_settlement_entries" ADD COLUMN "occurredAt" TIMESTAMP(3);

UPDATE "external_order_batches" SET "occurredAt" = "createdAt" WHERE "occurredAt" IS NULL;
UPDATE "orders" SET "occurredAt" = "createdAt"
  WHERE "occurredAt" IS NULL AND "source" = 'EXTERNAL_PARTNER';
UPDATE "vendor_settlement_entries" e SET "occurredAt" = b."occurredAt"
  FROM "external_settlements" s
  JOIN "external_order_batches" b ON b."id" = s."batchId"
  WHERE e."occurredAt" IS NULL
    AND e."source" = 'EXTERNAL_PARTNER'
    AND e."sourceReference" = s."id"::text;

CREATE INDEX "external_order_batches_tenantId_occurredAt_idx"
  ON "external_order_batches"("tenantId", "occurredAt");
