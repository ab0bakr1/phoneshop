-- SRS 5.2, 5.4, 14.2, 14.4
ALTER TABLE "product_units" ADD CONSTRAINT "units_status_check"
  CHECK ("status" IN ('AVAILABLE','RESERVED','SOLD','PENDING_INSPECTION','WRITTEN_OFF'));
CREATE TABLE "inventories" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "branchId" UUID NOT NULL REFERENCES "branches"("id"), "variantId" UUID NOT NULL REFERENCES "product_variants"("id"),
  "quantity" DECIMAL(18,2) NOT NULL, "reservedQuantity" DECIMAL(18,2) NOT NULL DEFAULT 0, "averageCostYER" DECIMAL(18,2),
  UNIQUE ("branchId","variantId"),
  CONSTRAINT "inventories_qty_check" CHECK ("reservedQuantity" >= 0 AND "reservedQuantity" <= "quantity" AND "quantity" = trunc("quantity")));
CREATE TABLE "stock_movements" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "branchId" UUID NOT NULL REFERENCES "branches"("id"), "variantId" UUID NOT NULL REFERENCES "product_variants"("id"),
  "productUnitId" UUID REFERENCES "product_units"("id"), "movementType" TEXT NOT NULL, "quantity" DECIMAL(18,2) NOT NULL,
  "sourceType" TEXT NOT NULL, "sourceId" UUID NOT NULL, "performedBy" UUID NOT NULL REFERENCES "users"("id"),
  "reason" TEXT NOT NULL CHECK (btrim("reason") <> ''), "unitCostYER" DECIMAL(18,2),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());
CREATE INDEX ON "stock_movements" ("variantId","createdAt");
CREATE FUNCTION forbid_movement_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stock movements are append-only'; END $$;
CREATE TRIGGER movements_no_change BEFORE UPDATE OR DELETE ON "stock_movements" FOR EACH ROW EXECUTE FUNCTION forbid_movement_change();
CREATE TABLE "stock_adjustments" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "branchId" UUID NOT NULL REFERENCES "branches"("id"), "variantId" UUID NOT NULL REFERENCES "product_variants"("id"),
  "productUnitId" UUID REFERENCES "product_units"("id"), "quantityDelta" DECIMAL(18,2) NOT NULL, "reason" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','APPROVED','REJECTED')),
  "requestedBy" UUID NOT NULL REFERENCES "users"("id"), "reviewedBy" UUID REFERENCES "users"("id"),
  "reviewedAt" TIMESTAMPTZ(3), "rejectionReason" TEXT, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CHECK ("quantityDelta" <> 0 AND "quantityDelta" = trunc("quantityDelta")),
  CHECK ("productUnitId" IS NULL OR abs("quantityDelta") = 1));
CREATE TABLE "product_unit_acquisitions" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "productUnitId" UUID NOT NULL REFERENCES "product_units"("id"), "variantId" UUID NOT NULL REFERENCES "product_variants"("id"),
  "costSource" TEXT NOT NULL CHECK ("costSource" IN ('OPENING','PURCHASE','BUYBACK')),
  "purchaseReceiptItemId" UUID, "buybackTransactionId" UUID,
  "unitCost" DECIMAL(18,2) NOT NULL CHECK ("unitCost" > 0), "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "exchangeRate" DECIMAL(18,6) NOT NULL, "unitCostYER" DECIMAL(18,2) NOT NULL,
  "acquiredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(), "endedAt" TIMESTAMPTZ(3));
CREATE UNIQUE INDEX "unit_open_cycle" ON "product_unit_acquisitions" ("productUnitId") WHERE "endedAt" IS NULL;
