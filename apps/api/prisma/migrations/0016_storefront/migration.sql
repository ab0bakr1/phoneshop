-- SRS 3.1, 5.3, 6.1, 6.4, 7.2, 8.1, 8.3. Unit 13.
ALTER TABLE "sales" ADD COLUMN "paymentMethod" TEXT CHECK ("paymentMethod" IN ('CASH','CASH_ON_DELIVERY','BANK_TRANSFER')),
  ADD COLUMN "confirmedAt" TIMESTAMPTZ(3), ADD COLUMN "confirmedBy" UUID REFERENCES "users"("id"),
  ADD COLUMN "completedAt" TIMESTAMPTZ(3);
ALTER TABLE "sales" DROP CONSTRAINT "sales_status_check";
ALTER TABLE "sales" ADD CONSTRAINT "sales_status_check"
  CHECK ("status" IN ('PENDING_CONFIRMATION','CONFIRMED','COMPLETED','CANCELLED','EXPIRED'));
ALTER TABLE "sales" ADD CONSTRAINT "sales_online_states" CHECK ("channel" <> 'STORE' OR "status" IN ('COMPLETED','CANCELLED'));
ALTER TABLE "sales" ADD CONSTRAINT "sales_online_method" CHECK (("channel" = 'STORE') = ("paymentMethod" IS NULL));

CREATE OR REPLACE FUNCTION sales_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE changed TEXT[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    changed := CASE
      WHEN OLD."status" = 'PENDING_CONFIRMATION' AND NEW."status" = 'CONFIRMED' THEN ARRAY['status','confirmedAt','confirmedBy']
      WHEN OLD."status" = 'PENDING_CONFIRMATION' AND NEW."status" = 'EXPIRED' THEN ARRAY['status']
      WHEN OLD."status" = 'CONFIRMED' AND NEW."status" = 'COMPLETED' THEN ARRAY['status','completedAt']
      WHEN OLD."status" IN ('PENDING_CONFIRMATION','CONFIRMED','COMPLETED') AND NEW."status" = 'CANCELLED'
        THEN ARRAY['status','cancelledAt','cancelledBy','cancellationReason'] END;
    IF changed IS NOT NULL AND to_jsonb(NEW) - changed = to_jsonb(OLD) - changed THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'sales are immutable';
END $$;

-- An online line has no cost until the goods leave the shop.
ALTER TABLE "sale_items" ALTER COLUMN "unitCostSnapshot" DROP NOT NULL;
CREATE OR REPLACE FUNCTION sale_items_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(NEW) - 'releasedAt' = to_jsonb(OLD) - 'releasedAt' THEN RETURN NEW; END IF;
    IF to_jsonb(NEW) - 'unitCostSnapshot' = to_jsonb(OLD) - 'unitCostSnapshot'
       AND EXISTS (SELECT 1 FROM "sales" WHERE "id" = OLD."saleId" AND "status" = 'CONFIRMED') THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'sale items are immutable';
END $$;

CREATE TABLE "stock_reservations" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "saleId" UUID NOT NULL UNIQUE REFERENCES "sales"("id"),
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE' CHECK ("status" IN ('ACTIVE','CONSUMED','RELEASED','EXPIRED')));
CREATE INDEX ON "stock_reservations" ("status","expiresAt");
CREATE TABLE "stock_reservation_items" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "reservationId" UUID NOT NULL REFERENCES "stock_reservations"("id"),
  "variantId" UUID NOT NULL REFERENCES "product_variants"("id"), "productUnitId" UUID REFERENCES "product_units"("id"),
  "quantity" DECIMAL(18,2) NOT NULL CHECK ("quantity" > 0), CHECK ("productUnitId" IS NULL OR "quantity" = 1));
CREATE INDEX ON "stock_reservation_items" ("reservationId");

CREATE TABLE "sale_deliveries" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "saleId" UUID NOT NULL UNIQUE REFERENCES "sales"("id"),
  "recipientName" TEXT NOT NULL CHECK (btrim("recipientName") <> ''), "recipientPhone" TEXT NOT NULL,
  "addressSnapshot" TEXT NOT NULL CHECK (btrim("addressSnapshot") <> ''),
  "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','OUT_FOR_DELIVERY','DELIVERED','FAILED')),
  "deliveredBy" UUID REFERENCES "users"("id"), "deliveredAt" TIMESTAMPTZ(3), "notes" TEXT);

CREATE TABLE "otp_challenges" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "phoneNormalized" TEXT NOT NULL, "purpose" TEXT NOT NULL,
  "codeHash" TEXT NOT NULL, "attempts" INT NOT NULL DEFAULT 0, "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "consumedAt" TIMESTAMPTZ(3), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());
CREATE INDEX ON "otp_challenges" ("phoneNormalized","createdAt");

CREATE TABLE "product_images" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "productId" UUID NOT NULL REFERENCES "products"("id"),
  "storageKey" TEXT NOT NULL UNIQUE, "mimeType" TEXT NOT NULL CHECK ("mimeType" IN ('image/jpeg','image/png','image/webp')),
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());
CREATE INDEX ON "product_images" ("productId");

ALTER TABLE "repair_estimate_approvals" DROP CONSTRAINT "repair_estimate_approvals_approvalChannel_check";
ALTER TABLE "repair_estimate_approvals" ADD CONSTRAINT "repair_estimate_approvals_approvalChannel_check"
  CHECK ("approvalChannel" IN ('IN_STORE','PHONE','WHATSAPP','WEBSITE','MOBILE_APP'));
