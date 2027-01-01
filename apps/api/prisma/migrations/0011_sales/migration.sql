-- SRS 6, 11.1, 14.3. Unit 8.
CREATE TABLE "sales" (
  "id" UUID PRIMARY KEY, "branchId" UUID NOT NULL REFERENCES "branches"("id"),
  "customerId" UUID REFERENCES "customers"("id"), "createdBy" UUID NOT NULL REFERENCES "users"("id"),
  "channel" TEXT NOT NULL CHECK ("channel" IN ('STORE','WEBSITE','MOBILE_APP')),
  "fulfillmentMethod" TEXT NOT NULL CHECK ("fulfillmentMethod" IN ('PICKUP','DELIVERY')),
  "status" TEXT NOT NULL DEFAULT 'COMPLETED' CHECK ("status" IN ('COMPLETED','CANCELLED')),
  "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "discountTotal" DECIMAL(18,2) NOT NULL, "taxTotal" DECIMAL(18,2) NOT NULL, "deliveryFee" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "totalAmount" DECIMAL(18,2) NOT NULL, "exchangeRate" DECIMAL(18,6) NOT NULL, "totalAmountYER" DECIMAL(18,2) NOT NULL,
  "customerNameSnapshot" TEXT, "customerPhoneSnapshot" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "cancelledAt" TIMESTAMPTZ(3), "cancelledBy" UUID REFERENCES "users"("id"), "cancellationReason" TEXT,
  CHECK ("customerId" IS NOT NULL OR ("channel" = 'STORE' AND "fulfillmentMethod" = 'PICKUP')),
  CHECK (num_nonnulls("cancelledAt","cancelledBy","cancellationReason") = CASE WHEN "status" = 'CANCELLED' THEN 3 ELSE 0 END));
CREATE INDEX ON "sales" ("createdAt");
CREATE INDEX ON "sales" ("customerId");

CREATE TABLE "sale_items" (
  "id" UUID PRIMARY KEY, "saleId" UUID NOT NULL REFERENCES "sales"("id"),
  "variantId" UUID NOT NULL REFERENCES "product_variants"("id"), "productUnitId" UUID REFERENCES "product_units"("id"),
  "quantity" DECIMAL(18,2) NOT NULL CHECK ("quantity" > 0), "unitPrice" DECIMAL(18,2) NOT NULL,
  "unitCostSnapshot" DECIMAL(18,2) NOT NULL, -- always YER
  "discountAmount" DECIMAL(18,2) NOT NULL, "taxRate" DECIMAL(5,2) NOT NULL, "taxAmount" DECIMAL(18,2) NOT NULL,
  "releasedAt" TIMESTAMPTZ(3),
  CHECK ("productUnitId" IS NULL OR "quantity" = 1));
CREATE UNIQUE INDEX "sale_items_active_unit" ON "sale_items" ("productUnitId")
  WHERE "productUnitId" IS NOT NULL AND "releasedAt" IS NULL;
CREATE INDEX ON "sale_items" ("saleId");

CREATE TABLE "warranties" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "warrantyType" TEXT NOT NULL CHECK ("warrantyType" IN ('PRODUCT','REPAIR')),
  "saleItemId" UUID UNIQUE REFERENCES "sale_items"("id"), "repairTicketId" UUID UNIQUE, -- FK added by unit 10
  "startsAt" TIMESTAMPTZ(3) NOT NULL, "endsAt" TIMESTAMPTZ(3) NOT NULL,
  "terms" TEXT NOT NULL DEFAULT '', "exclusions" TEXT NOT NULL DEFAULT '',
  "voidedAt" TIMESTAMPTZ(3), "voidedBy" UUID REFERENCES "users"("id"), "voidReason" TEXT,
  CHECK ("endsAt" > "startsAt"),
  CHECK (CASE "warrantyType" WHEN 'PRODUCT' THEN "saleItemId" IS NOT NULL AND "repairTicketId" IS NULL
         ELSE "repairTicketId" IS NOT NULL AND "saleItemId" IS NULL END),
  CHECK (num_nonnulls("voidedAt","voidedBy","voidReason") IN (0,3)));

-- Deferred: the invoice is written first, then the sale with the totals taken from it.
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_sale_fk" FOREIGN KEY ("saleId") REFERENCES "sales"("id") DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "invoice_items" ADD CONSTRAINT "invoice_items_sale_item_fk" FOREIGN KEY ("saleItemId") REFERENCES "sale_items"("id") DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION sales_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."status" = 'COMPLETED' AND NEW."status" = 'CANCELLED'
     AND to_jsonb(NEW) - ARRAY['status','cancelledAt','cancelledBy','cancellationReason']
       = to_jsonb(OLD) - ARRAY['status','cancelledAt','cancelledBy','cancellationReason']
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'sales are immutable';
END $$;
CREATE TRIGGER sales_immutable BEFORE UPDATE OR DELETE ON "sales" FOR EACH ROW EXECUTE FUNCTION sales_guard();
CREATE FUNCTION sale_items_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND to_jsonb(NEW) - 'releasedAt' = to_jsonb(OLD) - 'releasedAt' THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'sale items are immutable';
END $$;
CREATE TRIGGER sale_items_immutable BEFORE UPDATE OR DELETE ON "sale_items" FOR EACH ROW EXECUTE FUNCTION sale_items_guard();
