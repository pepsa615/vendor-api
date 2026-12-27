-- Track 2: admin-generated external (partner) orders + settlement.
-- Record-only orders (status RECORDED, source EXTERNAL_PARTNER) are excluded
-- from dispatch/manifest eligibility whitelists. ExternalSettlementLine has a
-- unique orderId: the double-settle lock.

ALTER TYPE "SettlementEntrySource" ADD VALUE IF NOT EXISTS 'EXTERNAL_PARTNER';
ALTER TYPE "OrderSource" ADD VALUE IF NOT EXISTS 'EXTERNAL_PARTNER';
ALTER TYPE "VendorOrderStatus" ADD VALUE IF NOT EXISTS 'RECORDED';

CREATE TYPE "ExternalOrderBatchStatus" AS ENUM ('GENERATED', 'PARTIALLY_SETTLED', 'SETTLED', 'VOID');
CREATE TYPE "ExternalSettlementStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED');

CREATE TABLE "external_order_batches" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "partnerId" TEXT NOT NULL,
    "partnerName" TEXT NOT NULL,
    "dispatcherId" UUID NOT NULL,
    "riderUserId" UUID NOT NULL,
    "revenueSharePct" DECIMAL(5,2) NOT NULL,
    "count" INTEGER NOT NULL,
    "amountPerOrderMinor" INTEGER NOT NULL,
    "totalAmountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "status" "ExternalOrderBatchStatus" NOT NULL DEFAULT 'GENERATED',
    "claimedCount" INTEGER NOT NULL DEFAULT 0,
    "settledCount" INTEGER NOT NULL DEFAULT 0,
    "settledAmountMinor" INTEGER NOT NULL DEFAULT 0,
    "externalReferencePrefix" TEXT,
    "note" TEXT,
    "reason" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "external_order_batches_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "external_settlements" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "partnerId" TEXT NOT NULL,
    "partnerName" TEXT NOT NULL,
    "batchId" UUID,
    "fundingReference" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "orderCount" INTEGER NOT NULL,
    "totalAmountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "status" "ExternalSettlementStatus" NOT NULL DEFAULT 'PENDING',
    "paymentReference" TEXT,
    "lastError" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "approvalReference" TEXT,
    "idempotencyKey" TEXT,
    "createdById" TEXT NOT NULL,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "external_settlements_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "external_settlement_lines" (
    "id" UUID NOT NULL,
    "settlementId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "external_settlement_lines_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "orders"
    ADD COLUMN "partnerId" TEXT,
    ADD COLUMN "partnerName" TEXT,
    ADD COLUMN "generationBatchId" UUID,
    ADD COLUMN "externalReference" TEXT,
    ADD COLUMN "dispatcherId" UUID,
    ADD COLUMN "riderUserId" UUID,
    ADD COLUMN "revenueSharePct" DECIMAL(5,2);

ALTER TABLE "vendor_settlement_entries"
    ADD COLUMN "partnerId" TEXT;

CREATE UNIQUE INDEX "orders_tenantId_partnerId_externalReference_key" ON "orders"("tenantId", "partnerId", "externalReference");
CREATE INDEX "orders_tenantId_partnerId_createdAt_idx" ON "orders"("tenantId", "partnerId", "createdAt");
CREATE INDEX "orders_generationBatchId_idx" ON "orders"("generationBatchId");
CREATE INDEX "orders_riderUserId_source_createdAt_idx" ON "orders"("riderUserId", "source", "createdAt");
CREATE INDEX "vendor_settlement_entries_tenantId_partnerId_createdAt_idx" ON "vendor_settlement_entries"("tenantId", "partnerId", "createdAt");

CREATE UNIQUE INDEX "external_order_batches_idempotencyKey_key" ON "external_order_batches"("idempotencyKey");
CREATE INDEX "external_order_batches_tenantId_partnerId_createdAt_idx" ON "external_order_batches"("tenantId", "partnerId", "createdAt");
CREATE INDEX "external_order_batches_tenantId_status_createdAt_idx" ON "external_order_batches"("tenantId", "status", "createdAt");

CREATE UNIQUE INDEX "external_settlements_idempotencyKey_key" ON "external_settlements"("idempotencyKey");
CREATE INDEX "external_settlements_tenantId_partnerId_createdAt_idx" ON "external_settlements"("tenantId", "partnerId", "createdAt");
CREATE INDEX "external_settlements_tenantId_status_createdAt_idx" ON "external_settlements"("tenantId", "status", "createdAt");

CREATE UNIQUE INDEX "external_settlement_lines_orderId_key" ON "external_settlement_lines"("orderId");
CREATE INDEX "external_settlement_lines_settlementId_idx" ON "external_settlement_lines"("settlementId");

ALTER TABLE "external_order_batches" ADD CONSTRAINT "external_order_batches_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "external_order_batches" ADD CONSTRAINT "external_order_batches_dispatcherId_fkey" FOREIGN KEY ("dispatcherId") REFERENCES "dispatchers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "external_settlements" ADD CONSTRAINT "external_settlements_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "external_settlements" ADD CONSTRAINT "external_settlements_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "external_order_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "external_settlement_lines" ADD CONSTRAINT "external_settlement_lines_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "external_settlements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "external_settlement_lines" ADD CONSTRAINT "external_settlement_lines_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "orders" ADD CONSTRAINT "orders_generationBatchId_fkey" FOREIGN KEY ("generationBatchId") REFERENCES "external_order_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "orders" ADD CONSTRAINT "orders_dispatcherId_fkey" FOREIGN KEY ("dispatcherId") REFERENCES "dispatchers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
