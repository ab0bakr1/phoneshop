-- SRS 7.4, 11.2, 14.3, 14.5, 14.12. Unit 9.
CREATE TABLE "sales_returns" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "saleId" UUID NOT NULL REFERENCES "sales"("id"), "invoiceId" UUID NOT NULL REFERENCES "invoices"("id"),
  "status" TEXT NOT NULL DEFAULT 'REQUESTED' CHECK ("status" IN ('REQUESTED','ACCEPTED','REJECTED','CANCELLED')),
  "reason" TEXT NOT NULL CHECK (btrim("reason") <> ''),
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "inspectedBy" UUID REFERENCES "users"("id"), "inspectedAt" TIMESTAMPTZ(3),
  "closedBy" UUID REFERENCES "users"("id"), "closedAt" TIMESTAMPTZ(3), "closeReason" TEXT, -- rejection or cancellation
  "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  -- Set once, on acceptance, at the invoice's rate (SRS 4.1).
  "totalAmount" DECIMAL(18,2), "exchangeRate" DECIMAL(18,6), "totalAmountYER" DECIMAL(18,2),
  CHECK (num_nonnulls("inspectedBy","inspectedAt","totalAmount","exchangeRate","totalAmountYER") = CASE WHEN "status" = 'ACCEPTED' THEN 5 ELSE 0 END),
  CHECK (num_nonnulls("closedBy","closedAt","closeReason") = CASE WHEN "status" IN ('REJECTED','CANCELLED') THEN 3 ELSE 0 END));
CREATE INDEX ON "sales_returns" ("saleId");
CREATE INDEX ON "sales_returns" ("invoiceId");
CREATE INDEX ON "sales_returns" ("status","createdAt");

CREATE TABLE "sales_return_items" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "salesReturnId" UUID NOT NULL REFERENCES "sales_returns"("id"),
  "saleItemId" UUID NOT NULL REFERENCES "sale_items"("id"), "invoiceItemId" UUID NOT NULL REFERENCES "invoice_items"("id"),
  "quantity" DECIMAL(18,2) NOT NULL CHECK ("quantity" > 0 AND "quantity" = trunc("quantity")),
  "itemCondition" TEXT, "restockDecision" TEXT CHECK ("restockDecision" IN ('RESTOCK','DAMAGED')),
  "amount" DECIMAL(18,2) CHECK ("amount" >= 0),
  UNIQUE ("salesReturnId","saleItemId"),
  CHECK (num_nonnulls("itemCondition","restockDecision","amount") IN (0,3)));
CREATE INDEX ON "sales_return_items" ("saleItemId");

CREATE FUNCTION sales_returns_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free TEXT[] := ARRAY['status','inspectedBy','inspectedAt','closedBy','closedAt','closeReason','totalAmount','exchangeRate','totalAmountYER'];
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."status" = 'REQUESTED' AND NEW."status" <> 'REQUESTED' AND to_jsonb(NEW) - free = to_jsonb(OLD) - free
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'sales returns are immutable';
END $$;
CREATE TRIGGER sales_returns_immutable BEFORE UPDATE OR DELETE ON "sales_returns" FOR EACH ROW EXECUTE FUNCTION sales_returns_guard();
-- The inspection result is written once, while the return is still open.
CREATE FUNCTION sales_return_items_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free TEXT[] := ARRAY['itemCondition','restockDecision','amount'];
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."amount" IS NULL AND to_jsonb(NEW) - free = to_jsonb(OLD) - free
     AND (SELECT "status" FROM "sales_returns" WHERE "id" = OLD."salesReturnId") = 'REQUESTED'
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'sales return items are immutable';
END $$;
CREATE TRIGGER sales_return_items_immutable BEFORE UPDATE OR DELETE ON "sales_return_items" FOR EACH ROW EXECUTE FUNCTION sales_return_items_guard();

CREATE TABLE "refunds" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "paymentId" UUID NOT NULL REFERENCES "payments"("id"),
  "salesReturnId" UUID REFERENCES "sales_returns"("id"), -- NULL: credit left by a cancellation
  "disbursementId" UUID UNIQUE REFERENCES "disbursements"("id"),
  "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','EXECUTED','REVERSED')),
  "reason" TEXT NOT NULL CHECK (btrim("reason") <> ''),
  "amount" DECIMAL(18,2) NOT NULL CHECK ("amount" > 0), "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  -- The day rate of the money actually leaving the shop.
  "exchangeRate" DECIMAL(18,6), "amountYER" DECIMAL(18,2),
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CHECK (num_nonnulls("disbursementId","exchangeRate","amountYER") = CASE WHEN "status" = 'PENDING' THEN 0 ELSE 3 END));
CREATE INDEX ON "refunds" ("paymentId");
CREATE INDEX ON "refunds" ("salesReturnId");
CREATE INDEX ON "refunds" ("status","createdAt");
CREATE FUNCTION refunds_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free TEXT[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    free := CASE
      WHEN OLD."status" = 'PENDING' AND NEW."status" = 'EXECUTED' THEN ARRAY['status','disbursementId','exchangeRate','amountYER']
      WHEN OLD."status" = 'EXECUTED' AND NEW."status" = 'REVERSED' THEN ARRAY['status'] END;
    IF free IS NOT NULL AND to_jsonb(NEW) - free = to_jsonb(OLD) - free THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'refunds are immutable';
END $$;
CREATE TRIGGER refunds_immutable BEFORE UPDATE OR DELETE ON "refunds" FOR EACH ROW EXECUTE FUNCTION refunds_guard();

ALTER TABLE "disbursements" DROP CONSTRAINT "disbursements_purpose_check";
ALTER TABLE "disbursements" ADD CONSTRAINT "disbursements_purpose_check" CHECK ("purpose" IN ('PURCHASE','EXPENSE','REFUND'));
