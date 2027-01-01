-- SRS 5.4, 10.1, 14.5. Unit 6.
CREATE TABLE "suppliers" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "name" TEXT NOT NULL CHECK (btrim("name") <> ''),
  "phone" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());
CREATE UNIQUE INDEX "suppliers_name_unique" ON "suppliers" (normalize_name("name"));

CREATE TABLE "purchases" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "supplierId" UUID NOT NULL REFERENCES "suppliers"("id"),
  "status" TEXT NOT NULL DEFAULT 'DRAFT'
    CHECK ("status" IN ('DRAFT','ORDERED','PARTIALLY_RECEIVED','RECEIVED','CLOSED','CANCELLED')),
  "supplierInvoiceNumber" TEXT, "totalAmount" DECIMAL(18,2) NOT NULL CHECK ("totalAmount" > 0),
  "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "exchangeRate" DECIMAL(18,6), "totalAmountYER" DECIMAL(18,2), "statusReason" TEXT,
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "orderedAt" TIMESTAMPTZ(3),
  CONSTRAINT "purchases_rate_check" CHECK ("status" IN ('DRAFT','CANCELLED') OR ("exchangeRate" IS NOT NULL AND "totalAmountYER" IS NOT NULL)));
-- A cancelled order frees its invoice number.
CREATE UNIQUE INDEX "purchases_supplier_invoice_unique" ON "purchases" ("supplierId","supplierInvoiceNumber")
  WHERE "supplierInvoiceNumber" IS NOT NULL AND "status" <> 'CANCELLED';
CREATE INDEX ON "purchases" ("status","createdAt");

CREATE TABLE "purchase_items" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "purchaseId" UUID NOT NULL REFERENCES "purchases"("id"),
  "variantId" UUID NOT NULL REFERENCES "product_variants"("id"),
  "quantity" DECIMAL(18,2) NOT NULL CHECK ("quantity" > 0 AND "quantity" = trunc("quantity")),
  "unitCost" DECIMAL(18,2) NOT NULL CHECK ("unitCost" > 0),
  UNIQUE ("purchaseId","variantId"));
CREATE FUNCTION purchase_items_draft_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT "status" FROM "purchases" WHERE "id" = coalesce(NEW."purchaseId", OLD."purchaseId")) <> 'DRAFT' THEN
    RAISE EXCEPTION 'purchase items change only while DRAFT';
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
CREATE TRIGGER purchase_items_guard BEFORE INSERT OR UPDATE OR DELETE ON "purchase_items"
  FOR EACH ROW EXECUTE FUNCTION purchase_items_draft_only();

CREATE TABLE "purchase_receipts" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "purchaseId" UUID NOT NULL REFERENCES "purchases"("id"),
  "branchId" UUID NOT NULL REFERENCES "branches"("id"), "receivedBy" UUID NOT NULL REFERENCES "users"("id"),
  "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(), "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "exchangeRate" DECIMAL(18,6) NOT NULL CHECK ("exchangeRate" > 0),
  "reversedAt" TIMESTAMPTZ(3), "reversedBy" UUID REFERENCES "users"("id"), "reversalReason" TEXT,
  CHECK (num_nulls("reversedAt","reversedBy","reversalReason") IN (0,3)));
CREATE INDEX ON "purchase_receipts" ("purchaseId");
CREATE TABLE "purchase_receipt_items" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "receiptId" UUID NOT NULL REFERENCES "purchase_receipts"("id"),
  "purchaseItemId" UUID NOT NULL REFERENCES "purchase_items"("id"),
  "variantId" UUID NOT NULL REFERENCES "product_variants"("id"),
  "receivedQuantity" DECIMAL(18,2) NOT NULL CHECK ("receivedQuantity" > 0 AND "receivedQuantity" = trunc("receivedQuantity")),
  UNIQUE ("receiptId","purchaseItemId"));

-- Receipts are never deleted; the only change is one reversal.
CREATE FUNCTION purchase_receipts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."reversedAt" IS NULL AND NEW."reversedAt" IS NOT NULL
     AND to_jsonb(NEW) - ARRAY['reversedAt','reversedBy','reversalReason'] = to_jsonb(OLD) - ARRAY['reversedAt','reversedBy','reversalReason']
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'purchase receipts are immutable';
END $$;
CREATE TRIGGER purchase_receipts_immutable BEFORE UPDATE OR DELETE ON "purchase_receipts"
  FOR EACH ROW EXECUTE FUNCTION purchase_receipts_guard();
CREATE FUNCTION forbid_receipt_item_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'purchase receipt items are append-only'; END $$;
CREATE TRIGGER purchase_receipt_items_immutable BEFORE UPDATE OR DELETE ON "purchase_receipt_items"
  FOR EACH ROW EXECUTE FUNCTION forbid_receipt_item_change();

ALTER TABLE "product_unit_acquisitions" ADD CONSTRAINT "acquisitions_receipt_item_fk"
  FOREIGN KEY ("purchaseReceiptItemId") REFERENCES "purchase_receipt_items"("id");
ALTER TABLE "product_unit_acquisitions" ADD CONSTRAINT "acquisitions_purchase_source"
  CHECK (("costSource" = 'PURCHASE') = ("purchaseReceiptItemId" IS NOT NULL));

ALTER TABLE "product_units" DROP CONSTRAINT "units_status_check";
ALTER TABLE "product_units" ADD CONSTRAINT "units_status_check"
  CHECK ("status" IN ('AVAILABLE','RESERVED','SOLD','PENDING_INSPECTION','WRITTEN_OFF','RECEIPT_REVERSED'));

-- Insertion order, to know whether stock left after a receipt. createdAt is the transaction start, so it cannot.
ALTER TABLE "stock_movements" ADD COLUMN "seq" BIGSERIAL NOT NULL;
CREATE INDEX ON "stock_movements" ("sourceId");
CREATE INDEX ON "stock_movements" ("productUnitId");
