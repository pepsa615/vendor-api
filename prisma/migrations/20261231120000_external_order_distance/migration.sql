-- Prince points: optional distance per external (Pepsa-sent) order.
-- Nullable: existing batches have unknown distance (never backfilled as 0).
ALTER TABLE "external_order_batches" ADD COLUMN "distanceMetresPerOrder" INTEGER;
ALTER TABLE "external_order_batches" ADD CONSTRAINT "external_order_batches_distanceMetresPerOrder_check"
  CHECK ("distanceMetresPerOrder" IS NULL OR ("distanceMetresPerOrder" >= 0 AND "distanceMetresPerOrder" <= 2000000));
ALTER TABLE "orders" ADD CONSTRAINT "orders_distanceMetres_check"
  CHECK ("distanceMetres" IS NULL OR "distanceMetres" >= 0);
