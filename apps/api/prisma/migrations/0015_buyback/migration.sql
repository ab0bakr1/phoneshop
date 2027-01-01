-- SRS 5.4, 9, 11.1, 14.9. Unit 12: used-device buyback.
CREATE TABLE "buyback_requests" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "branchId" UUID NOT NULL REFERENCES "branches"("id"),
  "customerId" UUID NOT NULL REFERENCES "customers"("id"),
  "customerNameSnapshot" TEXT NOT NULL, "contactPhoneSnapshot" TEXT NOT NULL,
  "deviceDescription" TEXT NOT NULL CHECK (btrim("deviceDescription") <> ''),
  "sellerIdType" TEXT NOT NULL CHECK ("sellerIdType" IN ('NATIONAL_ID','PASSPORT','OTHER')),
  "sellerIdNumber" TEXT NOT NULL CHECK (btrim("sellerIdNumber") <> ''),
  "ownershipDeclared" BOOLEAN NOT NULL CHECK ("ownershipDeclared"),
  "status" TEXT NOT NULL DEFAULT 'OPEN'
    CHECK ("status" IN ('OPEN','INSPECTED','OFFERED','COMPLETED','REJECTED','CANCELLED','REVERSED')),
  "closeReason" TEXT,
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());
CREATE INDEX ON "buyback_requests" ("status","createdAt");
CREATE INDEX ON "buyback_requests" ("customerId");

CREATE TABLE "device_inspections" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "seq" BIGSERIAL,
  "buybackRequestId" UUID NOT NULL REFERENCES "buyback_requests"("id"),
  "inspectedBy" UUID NOT NULL REFERENCES "users"("id"), "inspectedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "variantId" UUID NOT NULL REFERENCES "product_variants"("id"),
  "imei" TEXT, "serialNumber" TEXT,
  "condition" TEXT NOT NULL CHECK (btrim("condition") <> ''),
  "ownershipCheck" TEXT NOT NULL CHECK ("ownershipCheck" IN ('PASSED','FAILED')),
  "notes" TEXT,
  CHECK (num_nonnulls("imei","serialNumber") >= 1));
CREATE INDEX ON "device_inspections" ("buybackRequestId","seq");
CREATE TRIGGER device_inspections_immutable BEFORE UPDATE OR DELETE ON "device_inspections"
  FOR EACH ROW EXECUTE FUNCTION forbid_financial_change();

CREATE TABLE "buyback_offers" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "buybackRequestId" UUID NOT NULL REFERENCES "buyback_requests"("id"),
  "inspectionId" UUID NOT NULL REFERENCES "device_inspections"("id"),
  "version" INTEGER NOT NULL,
  "offeredAmount" DECIMAL(18,2) NOT NULL CHECK ("offeredAmount" > 0),
  "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "validUntil" TIMESTAMPTZ(3) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','ACCEPTED','DECLINED','SUPERSEDED')),
  "approvalChannel" TEXT CHECK ("approvalChannel" IN ('IN_STORE','PHONE','WHATSAPP')),
  "respondedAt" TIMESTAMPTZ(3), "respondedBy" UUID REFERENCES "users"("id"), "evidenceReference" TEXT,
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  UNIQUE ("buybackRequestId","version"),
  CHECK ("status" <> 'ACCEPTED' OR num_nonnulls("approvalChannel","respondedAt","respondedBy") = 3));

CREATE TABLE "buyback_transactions" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "branchId" UUID NOT NULL REFERENCES "branches"("id"),
  "buybackRequestId" UUID NOT NULL UNIQUE REFERENCES "buyback_requests"("id"),
  "offerId" UUID NOT NULL REFERENCES "buyback_offers"("id"),
  "productUnitId" UUID NOT NULL REFERENCES "product_units"("id"),
  "agreedAmount" DECIMAL(18,2) NOT NULL CHECK ("agreedAmount" > 0),
  "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "exchangeRate" DECIMAL(18,6) NOT NULL CHECK ("exchangeRate" > 0), "agreedAmountYER" DECIMAL(18,2) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED' CHECK ("status" IN ('COMPLETED','REVERSED')),
  -- What the unit looked like before, so a reversal puts it back. NULL: the shop had never owned it.
  "previousStatus" TEXT, "previousVariantId" UUID, "previousBranchId" UUID, "previousSerialNumber" TEXT,
  "releasedSaleItemId" UUID REFERENCES "sale_items"("id"),
  "completedBy" UUID NOT NULL REFERENCES "users"("id"), "completedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "reversedBy" UUID REFERENCES "users"("id"), "reversedAt" TIMESTAMPTZ(3), "reversalReason" TEXT,
  CHECK (num_nonnulls("reversedBy","reversedAt","reversalReason") = CASE WHEN "status" = 'REVERSED' THEN 3 ELSE 0 END));
CREATE INDEX ON "buyback_transactions" ("productUnitId");

CREATE FUNCTION buyback_transactions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free TEXT[] := ARRAY['status','reversedBy','reversedAt','reversalReason'];
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."status" = 'COMPLETED' AND NEW."status" = 'REVERSED'
     AND to_jsonb(NEW) - free = to_jsonb(OLD) - free THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'buyback transactions are immutable';
END $$;
CREATE TRIGGER buyback_transactions_immutable BEFORE UPDATE OR DELETE ON "buyback_transactions"
  FOR EACH ROW EXECUTE FUNCTION buyback_transactions_guard();

CREATE TABLE "buyback_payment_allocations" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "buybackTransactionId" UUID NOT NULL REFERENCES "buyback_transactions"("id"),
  "disbursementId" UUID NOT NULL REFERENCES "disbursements"("id"),
  "allocatedAmount" DECIMAL(18,2) NOT NULL CHECK ("allocatedAmount" > 0),
  "documentCurrencyAmount" DECIMAL(18,2) NOT NULL CHECK ("documentCurrencyAmount" > 0),
  "exchangeRate" DECIMAL(18,6) NOT NULL CHECK ("exchangeRate" > 0),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "reversedAt" TIMESTAMPTZ(3), "reversedBy" UUID REFERENCES "users"("id"), "reversalReason" TEXT,
  CHECK (num_nonnulls("reversedAt","reversedBy","reversalReason") IN (0,3)));
CREATE INDEX ON "buyback_payment_allocations" ("buybackTransactionId");
CREATE INDEX ON "buyback_payment_allocations" ("disbursementId");
CREATE TRIGGER buyback_allocations_immutable BEFORE UPDATE OR DELETE ON "buyback_payment_allocations"
  FOR EACH ROW EXECUTE FUNCTION reversal_only_guard();

ALTER TABLE "product_unit_acquisitions" ADD FOREIGN KEY ("buybackTransactionId") REFERENCES "buyback_transactions"("id");
-- A reversed cycle never happened: returns and sale cancellations must not reopen it.
ALTER TABLE "product_unit_acquisitions" ADD COLUMN "voidedAt" TIMESTAMPTZ(3);
UPDATE "product_unit_acquisitions" a SET "voidedAt" = r."reversedAt"
  FROM "purchase_receipt_items" ri JOIN "purchase_receipts" r ON r."id" = ri."receiptId"
  WHERE ri."id" = a."purchaseReceiptItemId" AND r."reversedAt" IS NOT NULL;

ALTER TABLE "product_units" DROP CONSTRAINT "units_status_check";
ALTER TABLE "product_units" ADD CONSTRAINT "units_status_check" CHECK ("status" IN
  ('AVAILABLE','RESERVED','SOLD','PENDING_INSPECTION','WRITTEN_OFF','RECEIPT_REVERSED','BUYBACK_REVERSED'));

-- The receipt or buyback that ended a warranty, so its reversal can restore it.
ALTER TABLE "warranties" ADD COLUMN "voidSourceId" UUID;

ALTER TABLE "disbursements" DROP CONSTRAINT "disbursements_purpose_check";
ALTER TABLE "disbursements" ADD CONSTRAINT "disbursements_purpose_check"
  CHECK ("purpose" IN ('PURCHASE','EXPENSE','REFUND','BUYBACK'));
ALTER TABLE "attachments" DROP CONSTRAINT "attachments_ownerType_check";
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_ownerType_check"
  CHECK ("ownerType" IN ('PAYMENT_PROOF','EXPENSE','DISBURSEMENT','REPAIR_TICKET','SOFTWARE_REQUEST','BUYBACK_REQUEST'));
