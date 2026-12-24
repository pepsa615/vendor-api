-- Vendor quotes are priced from the generic BAS price book, not a
-- per-tenant pricing setting, so the setting link becomes optional.
ALTER TABLE "pricing_quotes" ALTER COLUMN "pricingSettingId" DROP NOT NULL;
