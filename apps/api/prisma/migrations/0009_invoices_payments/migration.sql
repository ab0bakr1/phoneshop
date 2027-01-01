-- SRS 4.1, 6.3, 6.4, 7, 12.2, 14.6, 14.7, 14.12. Unit 7, batch 1.
CREATE TABLE "invoice_counters" ("year" INT PRIMARY KEY, "last" INT NOT NULL);

CREATE TABLE "invoices" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Source foreign keys are added by units 8, 10 and 11.
  "saleId" UUID, "repairTicketId" UUID, "softwareRequestId" UUID,
  "replacesInvoiceId" UUID REFERENCES "invoices"("id"),
  "customerId" UUID REFERENCES "customers"("id"),
  "branchId" UUID NOT NULL REFERENCES "branches"("id"),
  "invoiceNumber" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'ISSUED' CHECK ("status" IN ('ISSUED','CANCELLED')),
  "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "subtotalAmount" DECIMAL(18,2) NOT NULL, "discountTotal" DECIMAL(18,2) NOT NULL, "taxTotal" DECIMAL(18,2) NOT NULL,
  "totalAmount" DECIMAL(18,2) NOT NULL CHECK ("totalAmount" >= 0),
  "exchangeRate" DECIMAL(18,6) NOT NULL CHECK ("exchangeRate" > 0), "totalAmountYER" DECIMAL(18,2) NOT NULL,
  "issuedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(), "issuedBy" UUID NOT NULL REFERENCES "users"("id"),
  "cancelledAt" TIMESTAMPTZ(3), "cancelledBy" UUID REFERENCES "users"("id"), "cancellationReason" TEXT,
  CONSTRAINT "invoices_one_source" CHECK (num_nonnulls("saleId","repairTicketId","softwareRequestId") = 1),
  CONSTRAINT "invoices_total" CHECK ("totalAmount" = "subtotalAmount" - "discountTotal" + "taxTotal"),
  CONSTRAINT "invoices_cancel_fields" CHECK (num_nonnulls("cancelledAt","cancelledBy","cancellationReason") =
    CASE WHEN "status" = 'CANCELLED' THEN 3 ELSE 0 END));
CREATE UNIQUE INDEX "invoices_active_sale" ON "invoices" ("saleId") WHERE "status" <> 'CANCELLED';
CREATE UNIQUE INDEX "invoices_active_repair" ON "invoices" ("repairTicketId") WHERE "status" <> 'CANCELLED';
CREATE UNIQUE INDEX "invoices_active_software" ON "invoices" ("softwareRequestId") WHERE "status" <> 'CANCELLED';
CREATE INDEX ON "invoices" ("customerId");
CREATE INDEX ON "invoices" ("status","issuedAt");

CREATE TABLE "invoice_items" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "invoiceId" UUID NOT NULL REFERENCES "invoices"("id"),
  "position" INT NOT NULL, "description" TEXT NOT NULL CHECK (btrim("description") <> ''),
  "itemType" TEXT NOT NULL CHECK ("itemType" IN ('PRODUCT','SERVICE','PART','DELIVERY_FEE')),
  "saleItemId" UUID, "serviceId" UUID REFERENCES "services"("id"),
  "quantity" DECIMAL(18,2) NOT NULL CHECK ("quantity" > 0), "unitPrice" DECIMAL(18,2) NOT NULL CHECK ("unitPrice" >= 0),
  "discountAmount" DECIMAL(18,2) NOT NULL CHECK ("discountAmount" >= 0),
  "taxRate" DECIMAL(5,2) NOT NULL, "taxAmount" DECIMAL(18,2) NOT NULL CHECK ("taxAmount" >= 0),
  "lineTotal" DECIMAL(18,2) NOT NULL CHECK ("lineTotal" >= 0), "unitCostSnapshot" DECIMAL(18,2),
  UNIQUE ("invoiceId","position"),
  CHECK ("lineTotal" = "quantity" * "unitPrice" - "discountAmount" + "taxAmount"));

-- SRS 14.6: the only change to an invoice is one cancellation.
CREATE FUNCTION invoices_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."status" = 'ISSUED' AND NEW."status" = 'CANCELLED'
     AND to_jsonb(NEW) - ARRAY['status','cancelledAt','cancelledBy','cancellationReason']
       = to_jsonb(OLD) - ARRAY['status','cancelledAt','cancelledBy','cancellationReason']
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'invoices are immutable';
END $$;
CREATE TRIGGER invoices_immutable BEFORE UPDATE OR DELETE ON "invoices" FOR EACH ROW EXECUTE FUNCTION invoices_guard();
CREATE FUNCTION forbid_financial_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$;
CREATE TRIGGER invoice_items_immutable BEFORE UPDATE OR DELETE ON "invoice_items" FOR EACH ROW EXECUTE FUNCTION forbid_financial_change();
-- Lines must add up to the header when the transaction commits.
CREATE FUNCTION invoice_lines_match() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT sum("lineTotal") FROM "invoice_items" WHERE "invoiceId" = NEW."invoiceId")
     <> (SELECT "totalAmount" FROM "invoices" WHERE "id" = NEW."invoiceId") THEN
    RAISE EXCEPTION 'invoice lines do not match the total';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER invoice_items_match AFTER INSERT ON "invoice_items"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION invoice_lines_match();

CREATE TABLE "bank_accounts" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "bankName" TEXT NOT NULL, "accountName" TEXT NOT NULL,
  "accountNumber" TEXT NOT NULL, "isActive" BOOLEAN NOT NULL DEFAULT true,
  UNIQUE ("bankName","accountNumber"));

CREATE TABLE "payments" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "customerId" UUID REFERENCES "customers"("id"), "branchId" UUID NOT NULL REFERENCES "branches"("id"),
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "method" TEXT NOT NULL CHECK ("method" IN ('CASH','CASH_ON_DELIVERY','BANK_TRANSFER')),
  "status" TEXT NOT NULL CHECK ("status" IN ('PENDING','CONFIRMED','REJECTED','REVERSED')),
  "amount" DECIMAL(18,2) NOT NULL CHECK ("amount" > 0), "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "exchangeRate" DECIMAL(18,6), "amountYER" DECIMAL(18,2), "paidAt" TIMESTAMPTZ(3) NOT NULL,
  "reviewedBy" UUID REFERENCES "users"("id"), "reviewedAt" TIMESTAMPTZ(3), "rejectionReason" TEXT,
  "reversedBy" UUID REFERENCES "users"("id"), "reversedAt" TIMESTAMPTZ(3), "reversalReason" TEXT,
  CHECK ("status" IN ('PENDING','REJECTED') OR num_nonnulls("exchangeRate","amountYER") = 2),
  CHECK (num_nonnulls("reversedBy","reversedAt","reversalReason") = CASE WHEN "status" = 'REVERSED' THEN 3 ELSE 0 END));
CREATE INDEX ON "payments" ("status","createdAt");
-- PENDING -> CONFIRMED | REJECTED, CONFIRMED -> REVERSED. Nothing else.
CREATE FUNCTION payments_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free TEXT[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    free := CASE
      WHEN OLD."status" = 'PENDING' AND NEW."status" = 'CONFIRMED' THEN ARRAY['status','exchangeRate','amountYER','paidAt','reviewedBy','reviewedAt']
      WHEN OLD."status" = 'PENDING' AND NEW."status" = 'REJECTED' THEN ARRAY['status','reviewedBy','reviewedAt','rejectionReason']
      WHEN OLD."status" = 'CONFIRMED' AND NEW."status" = 'REVERSED' THEN ARRAY['status','reversedBy','reversedAt','reversalReason'] END;
    IF free IS NOT NULL AND to_jsonb(NEW) - free = to_jsonb(OLD) - free THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'payments are immutable';
END $$;
CREATE TRIGGER payments_immutable BEFORE UPDATE OR DELETE ON "payments" FOR EACH ROW EXECUTE FUNCTION payments_guard();

CREATE TABLE "payment_proofs" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "paymentId" UUID NOT NULL UNIQUE REFERENCES "payments"("id"),
  "bankAccountId" UUID NOT NULL REFERENCES "bank_accounts"("id"), "proofFile" TEXT,
  "transactionReference" TEXT NOT NULL CHECK (btrim("transactionReference") <> ''),
  "transferredAt" TIMESTAMPTZ(3) NOT NULL,
  "reviewStatus" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("reviewStatus" IN ('PENDING','APPROVED','REJECTED','REVERSED')),
  "reviewedBy" UUID REFERENCES "users"("id"));
-- The same transfer cannot be collected twice.
CREATE UNIQUE INDEX "payment_proofs_reference_unique" ON "payment_proofs" ("bankAccountId", lower(btrim("transactionReference")))
  WHERE "reviewStatus" IN ('PENDING','APPROVED');

CREATE TABLE "payment_allocations" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "paymentId" UUID NOT NULL REFERENCES "payments"("id"), "invoiceId" UUID NOT NULL REFERENCES "invoices"("id"),
  "allocatedAmount" DECIMAL(18,2) NOT NULL CHECK ("allocatedAmount" > 0),
  -- Both stay NULL while the transfer is pending: nothing is settled yet.
  "invoiceCurrencyAmount" DECIMAL(18,2) CHECK ("invoiceCurrencyAmount" > 0), "exchangeRate" DECIMAL(18,6),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "reversedAt" TIMESTAMPTZ(3), "reversedBy" UUID REFERENCES "users"("id"), "reversalReason" TEXT,
  CHECK (num_nonnulls("invoiceCurrencyAmount","exchangeRate") IN (0,2)),
  CHECK (num_nonnulls("reversedAt","reversedBy","reversalReason") IN (0,3)));
CREATE INDEX ON "payment_allocations" ("paymentId");
CREATE INDEX ON "payment_allocations" ("invoiceId");
CREATE FUNCTION allocations_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."reversedAt" IS NULL AND NEW."reversedAt" IS NOT NULL
     AND to_jsonb(NEW) - ARRAY['reversedAt','reversedBy','reversalReason'] = to_jsonb(OLD) - ARRAY['reversedAt','reversedBy','reversalReason']
  THEN RETURN NEW; END IF;
  -- A pending transfer gets its invoice amount once, at verification.
  IF TG_OP = 'UPDATE' AND OLD."reversedAt" IS NULL AND OLD."invoiceCurrencyAmount" IS NULL AND NEW."invoiceCurrencyAmount" IS NOT NULL
     AND to_jsonb(NEW) - ARRAY['invoiceCurrencyAmount','exchangeRate'] = to_jsonb(OLD) - ARRAY['invoiceCurrencyAmount','exchangeRate']
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'payment allocations are immutable';
END $$;
CREATE TRIGGER allocations_immutable BEFORE UPDATE OR DELETE ON "payment_allocations" FOR EACH ROW EXECUTE FUNCTION allocations_guard();

CREATE TABLE "money_movements" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "paymentId" UUID REFERENCES "payments"("id"), "disbursementId" UUID, -- FK added with DISBURSEMENTS (batch 2)
  "branchId" UUID NOT NULL REFERENCES "branches"("id"), "performedBy" UUID NOT NULL REFERENCES "users"("id"),
  "direction" TEXT NOT NULL CHECK ("direction" IN ('IN','OUT')), "method" TEXT NOT NULL,
  "originalAmount" DECIMAL(18,2) NOT NULL CHECK ("originalAmount" > 0), "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "exchangeRate" DECIMAL(18,6) NOT NULL, "amountYER" DECIMAL(18,2) NOT NULL,
  "occurredAt" TIMESTAMPTZ(3) NOT NULL, "reversesId" UUID UNIQUE REFERENCES "money_movements"("id"),
  CONSTRAINT "movements_one_source" CHECK (num_nonnulls("paymentId","disbursementId") = 1));
CREATE UNIQUE INDEX "movements_payment_once" ON "money_movements" ("paymentId") WHERE "reversesId" IS NULL;
CREATE UNIQUE INDEX "movements_disbursement_once" ON "money_movements" ("disbursementId") WHERE "reversesId" IS NULL;
CREATE INDEX ON "money_movements" ("occurredAt");
CREATE TRIGGER money_movements_immutable BEFORE UPDATE OR DELETE ON "money_movements" FOR EACH ROW EXECUTE FUNCTION forbid_financial_change();
