-- SRS 8.1-8.5, 11.1, 13.2, 14.5, 14.8, 14.12. Unit 10.
CREATE TABLE "repair_counters" ("year" INT PRIMARY KEY, "last" INT NOT NULL);

CREATE TABLE "repair_tickets" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "ticketNumber" TEXT NOT NULL UNIQUE,
  "customerId" UUID NOT NULL REFERENCES "customers"("id"), "branchId" UUID NOT NULL REFERENCES "branches"("id"),
  "relatedTicketId" UUID REFERENCES "repair_tickets"("id"), -- warranty rework
  "channel" TEXT NOT NULL CHECK ("channel" IN ('STORE','WEBSITE','MOBILE_APP')),
  "status" TEXT NOT NULL CHECK ("status" IN ('REQUESTED','RECEIVED','DIAGNOSING','AWAITING_APPROVAL','APPROVED','IN_REPAIR','TESTING','READY','DELIVERED','REJECTED','UNREPAIRABLE','CANCELLED')),
  "problemDescription" TEXT NOT NULL CHECK (btrim("problemDescription") <> ''),
  "deviceBrand" TEXT NOT NULL, "deviceModel" TEXT NOT NULL, "imei" TEXT,
  "conditionOnIntake" TEXT, "accessoriesReceived" TEXT,
  "customerNameSnapshot" TEXT NOT NULL, "contactPhoneSnapshot" TEXT NOT NULL,
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "receivedBy" UUID REFERENCES "users"("id"), "receivedAt" TIMESTAMPTZ(3),
  "closeReason" TEXT,
  CHECK ("status" IN ('REQUESTED','CANCELLED') OR num_nonnulls("receivedBy","receivedAt","conditionOnIntake","accessoriesReceived") = 4));
CREATE INDEX ON "repair_tickets" ("customerId");
CREATE INDEX ON "repair_tickets" ("status","createdAt");
CREATE INDEX ON "repair_tickets" ("imei");

CREATE TABLE "repair_status_history" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "repairTicketId" UUID NOT NULL REFERENCES "repair_tickets"("id"),
  "fromStatus" TEXT, "toStatus" TEXT NOT NULL, "changedBy" UUID NOT NULL REFERENCES "users"("id"),
  "changedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp());
CREATE TABLE "repair_diagnoses" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "repairTicketId" UUID NOT NULL REFERENCES "repair_tickets"("id"),
  "technicianId" UUID NOT NULL REFERENCES "users"("id"), "diagnosis" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());
CREATE TABLE "repair_assignments" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "repairTicketId" UUID NOT NULL REFERENCES "repair_tickets"("id"),
  "technicianId" UUID NOT NULL REFERENCES "users"("id"), "assignedBy" UUID NOT NULL REFERENCES "users"("id"),
  "assignedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());

CREATE TABLE "repair_estimates" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "repairTicketId" UUID REFERENCES "repair_tickets"("id"),
  "softwareRequestId" UUID, -- FK added by unit 11
  "version" INT NOT NULL CHECK ("version" > 0),
  "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','APPROVED','REJECTED','SUPERSEDED')),
  -- A fee-only quote: approving it bills the fee and ends the ticket in this status (SRS 8.3).
  "closesAs" TEXT CHECK ("closesAs" IN ('REJECTED','UNREPAIRABLE','CANCELLED')),
  "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code"),
  "totalAmount" DECIMAL(18,2) NOT NULL CHECK ("totalAmount" >= 0), -- before tax
  "validUntil" TIMESTAMPTZ(3) NOT NULL,
  "invoiceId" UUID UNIQUE REFERENCES "invoices"("id"),
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CHECK (num_nonnulls("repairTicketId","softwareRequestId") = 1),
  CHECK (("invoiceId" IS NOT NULL) = ("status" = 'APPROVED')),
  UNIQUE ("repairTicketId","version"), UNIQUE ("softwareRequestId","version"));
CREATE UNIQUE INDEX "repair_estimates_one_pending" ON "repair_estimates" ("repairTicketId") WHERE "status" = 'PENDING';
CREATE TABLE "repair_estimate_items" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "estimateId" UUID NOT NULL REFERENCES "repair_estimates"("id"),
  "position" INT NOT NULL, "itemType" TEXT NOT NULL CHECK ("itemType" IN ('SERVICE','PART')),
  "serviceId" UUID REFERENCES "services"("id"), "description" TEXT NOT NULL,
  "quantity" INT NOT NULL CHECK ("quantity" > 0),
  "unitPrice" DECIMAL(18,2) NOT NULL CHECK ("unitPrice" >= 0),
  "discountAmount" DECIMAL(18,2) NOT NULL DEFAULT 0 CHECK ("discountAmount" >= 0));
CREATE TABLE "repair_estimate_approvals" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "estimateId" UUID NOT NULL UNIQUE REFERENCES "repair_estimates"("id"),
  "approvalChannel" TEXT NOT NULL CHECK ("approvalChannel" IN ('IN_STORE','PHONE','WHATSAPP')),
  "evidenceReference" TEXT, "recordedBy" UUID NOT NULL REFERENCES "users"("id"),
  "approvedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());

CREATE TABLE "repair_parts" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "repairTicketId" UUID NOT NULL REFERENCES "repair_tickets"("id"),
  "variantId" UUID NOT NULL REFERENCES "product_variants"("id"), "quantity" INT NOT NULL CHECK ("quantity" > 0),
  "stockMovementId" UUID NOT NULL UNIQUE REFERENCES "stock_movements"("id"),
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "returnMovementId" UUID UNIQUE REFERENCES "stock_movements"("id"), "returnedBy" UUID REFERENCES "users"("id"),
  "returnedAt" TIMESTAMPTZ(3), "returnReason" TEXT,
  CHECK (num_nonnulls("returnMovementId","returnedBy","returnedAt","returnReason") IN (0,4)));
CREATE INDEX ON "repair_parts" ("repairTicketId");

CREATE TABLE "repair_tests" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "repairTicketId" UUID NOT NULL REFERENCES "repair_tickets"("id"),
  "testName" TEXT NOT NULL, "result" TEXT NOT NULL CHECK ("result" IN ('PASS','FAIL')),
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp());
CREATE TABLE "repair_handovers" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "repairTicketId" UUID NOT NULL UNIQUE REFERENCES "repair_tickets"("id"),
  "handoverType" TEXT NOT NULL CHECK ("handoverType" IN ('DELIVERY','RETURN_UNREPAIRED')),
  "personName" TEXT NOT NULL CHECK (btrim("personName") <> ''), "unpaidReason" TEXT,
  "handledBy" UUID NOT NULL REFERENCES "users"("id"), "handedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());

ALTER TABLE "invoices" ADD FOREIGN KEY ("repairTicketId") REFERENCES "repair_tickets"("id");
ALTER TABLE "warranties" ADD FOREIGN KEY ("repairTicketId") REFERENCES "repair_tickets"("id");
ALTER TABLE "attachments" DROP CONSTRAINT "attachments_ownerType_check";
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_ownerType_check"
  CHECK ("ownerType" IN ('PAYMENT_PROOF','EXPENSE','DISBURSEMENT','REPAIR_TICKET'));

-- Quotes, approvals and history are evidence: append-only, except closing a PENDING quote.
CREATE FUNCTION repair_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$;
CREATE TRIGGER repair_estimate_items_immutable BEFORE UPDATE OR DELETE ON "repair_estimate_items" FOR EACH ROW EXECUTE FUNCTION repair_append_only();
CREATE TRIGGER repair_estimate_approvals_immutable BEFORE UPDATE OR DELETE ON "repair_estimate_approvals" FOR EACH ROW EXECUTE FUNCTION repair_append_only();
CREATE TRIGGER repair_status_history_immutable BEFORE UPDATE OR DELETE ON "repair_status_history" FOR EACH ROW EXECUTE FUNCTION repair_append_only();
CREATE FUNCTION repair_estimates_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."status" = 'PENDING' AND NEW."status" <> 'PENDING'
     AND to_jsonb(NEW) - ARRAY['status','invoiceId'] = to_jsonb(OLD) - ARRAY['status','invoiceId']
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'repair estimates are immutable';
END $$;
CREATE TRIGGER repair_estimates_immutable BEFORE UPDATE OR DELETE ON "repair_estimates" FOR EACH ROW EXECUTE FUNCTION repair_estimates_guard();
