-- SRS 5.4, 7.3, 7.5, 10.2, 10.3, 12.2, 13.2, 14.6, 14.12. Unit 7, batch 2.
CREATE TABLE "disbursements" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "branchId" UUID NOT NULL REFERENCES "branches"("id"),
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "method" TEXT NOT NULL CHECK ("method" IN ('CASH','BANK_TRANSFER')),
  "status" TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK ("status" IN ('CONFIRMED','REVERSED')),
  -- REFUND (unit 9) and BUYBACK (unit 12) are added by their units.
  "purpose" TEXT NOT NULL CHECK ("purpose" IN ('PURCHASE','EXPENSE')),
  "supplierId" UUID REFERENCES "suppliers"("id"),
  "amount" DECIMAL(18,2) NOT NULL CHECK ("amount" > 0), "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "exchangeRate" DECIMAL(18,6) NOT NULL CHECK ("exchangeRate" > 0), "amountYER" DECIMAL(18,2) NOT NULL,
  "paidAt" TIMESTAMPTZ(3) NOT NULL,
  "bankAccountId" UUID REFERENCES "bank_accounts"("id"), "transactionReference" TEXT,
  "reversedBy" UUID REFERENCES "users"("id"), "reversedAt" TIMESTAMPTZ(3), "reversalReason" TEXT,
  CHECK (("purpose" = 'PURCHASE') = ("supplierId" IS NOT NULL)),
  CHECK (num_nonnulls("bankAccountId","transactionReference") = CASE WHEN "method" = 'BANK_TRANSFER' THEN 2 ELSE 0 END),
  CHECK (num_nonnulls("reversedBy","reversedAt","reversalReason") = CASE WHEN "status" = 'REVERSED' THEN 3 ELSE 0 END));
CREATE INDEX ON "disbursements" ("createdAt");
CREATE UNIQUE INDEX "disbursements_reference_unique" ON "disbursements" ("bankAccountId", lower(btrim("transactionReference")))
  WHERE "status" = 'CONFIRMED';

CREATE TABLE "expenses" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "branchId" UUID NOT NULL REFERENCES "branches"("id"),
  "category" TEXT NOT NULL CHECK ("category" IN ('RENT','UTILITIES','SALARIES','SHIPPING','DEVICE_PREP','OTHER')),
  "description" TEXT NOT NULL CHECK (btrim("description") <> ''),
  "amount" DECIMAL(18,2) NOT NULL CHECK ("amount" > 0), "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "exchangeRate" DECIMAL(18,6) NOT NULL CHECK ("exchangeRate" > 0), "amountYER" DECIMAL(18,2) NOT NULL,
  "incurredAt" TIMESTAMPTZ(3) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RECORDED' CHECK ("status" IN ('RECORDED','CANCELLED')),
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "cancelledBy" UUID REFERENCES "users"("id"), "cancelledAt" TIMESTAMPTZ(3), "cancellationReason" TEXT,
  CHECK (num_nonnulls("cancelledBy","cancelledAt","cancellationReason") = CASE WHEN "status" = 'CANCELLED' THEN 3 ELSE 0 END));
CREATE INDEX ON "expenses" ("incurredAt");

CREATE TABLE "purchase_payment_allocations" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "purchaseId" UUID NOT NULL REFERENCES "purchases"("id"), "disbursementId" UUID NOT NULL REFERENCES "disbursements"("id"),
  "allocatedAmount" DECIMAL(18,2) NOT NULL CHECK ("allocatedAmount" > 0),
  "documentCurrencyAmount" DECIMAL(18,2) NOT NULL CHECK ("documentCurrencyAmount" > 0),
  "exchangeRate" DECIMAL(18,6) NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "reversedAt" TIMESTAMPTZ(3), "reversedBy" UUID REFERENCES "users"("id"), "reversalReason" TEXT,
  CHECK (num_nonnulls("reversedAt","reversedBy","reversalReason") IN (0,3)));
CREATE INDEX ON "purchase_payment_allocations" ("purchaseId");
CREATE INDEX ON "purchase_payment_allocations" ("disbursementId");

CREATE TABLE "expense_payment_allocations" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "expenseId" UUID NOT NULL REFERENCES "expenses"("id"), "disbursementId" UUID NOT NULL REFERENCES "disbursements"("id"),
  "allocatedAmount" DECIMAL(18,2) NOT NULL CHECK ("allocatedAmount" > 0),
  "documentCurrencyAmount" DECIMAL(18,2) NOT NULL CHECK ("documentCurrencyAmount" > 0),
  "exchangeRate" DECIMAL(18,6) NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "reversedAt" TIMESTAMPTZ(3), "reversedBy" UUID REFERENCES "users"("id"), "reversalReason" TEXT,
  CHECK (num_nonnulls("reversedAt","reversedBy","reversalReason") IN (0,3)));
CREATE INDEX ON "expense_payment_allocations" ("expenseId");
CREATE INDEX ON "expense_payment_allocations" ("disbursementId");

CREATE FUNCTION reversal_only_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."reversedAt" IS NULL AND NEW."reversedAt" IS NOT NULL
     AND to_jsonb(NEW) - ARRAY['reversedAt','reversedBy','reversalReason'] = to_jsonb(OLD) - ARRAY['reversedAt','reversedBy','reversalReason']
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION '% is immutable', TG_TABLE_NAME;
END $$;
CREATE TRIGGER purchase_allocations_immutable BEFORE UPDATE OR DELETE ON "purchase_payment_allocations" FOR EACH ROW EXECUTE FUNCTION reversal_only_guard();
CREATE TRIGGER expense_allocations_immutable BEFORE UPDATE OR DELETE ON "expense_payment_allocations" FOR EACH ROW EXECUTE FUNCTION reversal_only_guard();

CREATE FUNCTION disbursements_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free TEXT[] := ARRAY['status','reversedBy','reversedAt','reversalReason'];
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."status" = 'CONFIRMED' AND NEW."status" = 'REVERSED' AND to_jsonb(NEW) - free = to_jsonb(OLD) - free
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'disbursements are immutable';
END $$;
CREATE TRIGGER disbursements_immutable BEFORE UPDATE OR DELETE ON "disbursements" FOR EACH ROW EXECUTE FUNCTION disbursements_guard();

CREATE FUNCTION expenses_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free TEXT[] := ARRAY['status','cancelledBy','cancelledAt','cancellationReason'];
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."status" = 'RECORDED' AND NEW."status" = 'CANCELLED' AND to_jsonb(NEW) - free = to_jsonb(OLD) - free
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'expenses are immutable';
END $$;
CREATE TRIGGER expenses_immutable BEFORE UPDATE OR DELETE ON "expenses" FOR EACH ROW EXECUTE FUNCTION expenses_guard();

ALTER TABLE "money_movements" ADD CONSTRAINT "movements_disbursement_fk" FOREIGN KEY ("disbursementId") REFERENCES "disbursements"("id");

CREATE TABLE "unit_cost_adjustments" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "acquisitionId" UUID NOT NULL REFERENCES "product_unit_acquisitions"("id"),
  "type" TEXT NOT NULL CHECK ("type" IN ('PART','EXTERNAL_SERVICE','REVERSAL')),
  "stockMovementId" UUID REFERENCES "stock_movements"("id"), "expenseId" UUID REFERENCES "expenses"("id"),
  "reversesId" UUID UNIQUE REFERENCES "unit_cost_adjustments"("id"),
  "amount" DECIMAL(18,2) NOT NULL, "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "exchangeRate" DECIMAL(18,6) NOT NULL, "amountYER" DECIMAL(18,2) NOT NULL,
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CHECK (("type" = 'REVERSAL') = ("reversesId" IS NOT NULL)),
  CHECK ("type" <> 'PART' OR ("stockMovementId" IS NOT NULL AND "expenseId" IS NULL AND "amount" >= 0)),
  CHECK ("type" <> 'EXTERNAL_SERVICE' OR ("expenseId" IS NOT NULL AND "stockMovementId" IS NULL AND "amount" > 0)),
  CHECK ("type" <> 'REVERSAL' OR "amount" <= 0));
CREATE INDEX ON "unit_cost_adjustments" ("acquisitionId");
CREATE INDEX ON "unit_cost_adjustments" ("expenseId");
CREATE TRIGGER unit_cost_adjustments_immutable BEFORE UPDATE OR DELETE ON "unit_cost_adjustments" FOR EACH ROW EXECUTE FUNCTION forbid_financial_change();

CREATE TABLE "attachments" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "ownerType" TEXT NOT NULL CHECK ("ownerType" IN ('PAYMENT_PROOF','EXPENSE','DISBURSEMENT')), "ownerId" UUID NOT NULL,
  "storageKey" TEXT NOT NULL UNIQUE, "fileName" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL CHECK ("mimeType" IN ('image/jpeg','image/png','image/webp','application/pdf')),
  "sizeBytes" INT NOT NULL CHECK ("sizeBytes" > 0 AND "sizeBytes" <= 5242880), "sha256" TEXT NOT NULL,
  "uploadedBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());
CREATE INDEX ON "attachments" ("ownerType","ownerId");
CREATE TRIGGER attachments_immutable BEFORE UPDATE OR DELETE ON "attachments" FOR EACH ROW EXECUTE FUNCTION forbid_financial_change();

-- Fix for batch 1: a payment proof could be edited or deleted directly.
CREATE FUNCTION payment_proofs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE review TEXT[] := ARRAY['reviewStatus','reviewedBy'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- The file is attached once.
    IF OLD."proofFile" IS NULL AND NEW."proofFile" IS NOT NULL
       AND to_jsonb(NEW) - 'proofFile' = to_jsonb(OLD) - 'proofFile' THEN RETURN NEW; END IF;
    IF ((OLD."reviewStatus" = 'PENDING' AND NEW."reviewStatus" IN ('APPROVED','REJECTED'))
        OR (OLD."reviewStatus" = 'APPROVED' AND NEW."reviewStatus" = 'REVERSED'))
       AND to_jsonb(NEW) - review = to_jsonb(OLD) - review THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'payment proofs are immutable';
END $$;
CREATE TRIGGER payment_proofs_immutable BEFORE UPDATE OR DELETE ON "payment_proofs" FOR EACH ROW EXECUTE FUNCTION payment_proofs_guard();
