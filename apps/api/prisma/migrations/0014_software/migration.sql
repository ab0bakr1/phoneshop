-- SRS 8.1, 8.3, 8.6, 14.8, 14.12. Unit 11.
CREATE TABLE "software_counters" ("year" INT PRIMARY KEY, "last" INT NOT NULL);

CREATE TABLE "software_requests" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "requestNumber" TEXT NOT NULL UNIQUE,
  "customerId" UUID NOT NULL REFERENCES "customers"("id"), "branchId" UUID NOT NULL REFERENCES "branches"("id"),
  "channel" TEXT NOT NULL CHECK ("channel" IN ('STORE','WEBSITE','MOBILE_APP')),
  "status" TEXT NOT NULL CHECK ("status" IN ('REQUESTED','RECEIVED','DIAGNOSING','AWAITING_APPROVAL','APPROVED','IN_PROGRESS','TESTING','READY','DELIVERED','REJECTED','UNREPAIRABLE','CANCELLED')),
  "problemDescription" TEXT NOT NULL CHECK (btrim("problemDescription") <> ''),
  "deviceBrand" TEXT NOT NULL, "deviceModel" TEXT NOT NULL, "imei" TEXT,
  "conditionOnIntake" TEXT, "accessoriesReceived" TEXT,
  "customerNameSnapshot" TEXT NOT NULL, "contactPhoneSnapshot" TEXT NOT NULL,
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "receivedBy" UUID REFERENCES "users"("id"), "receivedAt" TIMESTAMPTZ(3),
  "closeReason" TEXT,
  CHECK ("status" IN ('REQUESTED','CANCELLED') OR num_nonnulls("receivedBy","receivedAt","conditionOnIntake","accessoriesReceived") = 4));
CREATE INDEX ON "software_requests" ("customerId");
CREATE INDEX ON "software_requests" ("status","createdAt");
CREATE INDEX ON "software_requests" ("imei");

CREATE TABLE "software_status_history" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "softwareRequestId" UUID NOT NULL REFERENCES "software_requests"("id"),
  "fromStatus" TEXT, "toStatus" TEXT NOT NULL, "changedBy" UUID NOT NULL REFERENCES "users"("id"),
  "changedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp());
CREATE TABLE "software_diagnoses" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "softwareRequestId" UUID NOT NULL REFERENCES "software_requests"("id"),
  "technicianId" UUID NOT NULL REFERENCES "users"("id"), "diagnosis" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());
CREATE TABLE "software_assignments" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "softwareRequestId" UUID NOT NULL REFERENCES "software_requests"("id"),
  "technicianId" UUID NOT NULL REFERENCES "users"("id"), "assignedBy" UUID NOT NULL REFERENCES "users"("id"),
  "assignedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());
CREATE TABLE "software_tests" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "softwareRequestId" UUID NOT NULL REFERENCES "software_requests"("id"),
  "testName" TEXT NOT NULL, "result" TEXT NOT NULL CHECK ("result" IN ('PASS','FAIL')),
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp());
CREATE TABLE "software_handovers" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "softwareRequestId" UUID NOT NULL UNIQUE REFERENCES "software_requests"("id"),
  "handoverType" TEXT NOT NULL CHECK ("handoverType" IN ('DELIVERY','RETURN_UNREPAIRED')),
  "personName" TEXT NOT NULL CHECK (btrim("personName") <> ''), "unpaidReason" TEXT,
  "handledBy" UUID NOT NULL REFERENCES "users"("id"), "handedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());

CREATE TABLE "software_jobs" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "repairTicketId" UUID REFERENCES "repair_tickets"("id"),
  "softwareRequestId" UUID REFERENCES "software_requests"("id"),
  "serviceType" TEXT NOT NULL CHECK ("serviceType" IN ('OS_INSTALL','BOOT_FIX','DATA_TRANSFER','FACTORY_RESET','SETUP')),
  "serviceId" UUID REFERENCES "services"("id"),
  "description" TEXT NOT NULL CHECK (btrim("description") <> ''),
  "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','DONE','FAILED')),
  "dataConsentAt" TIMESTAMPTZ(3), "consentReference" TEXT,
  "createdBy" UUID NOT NULL REFERENCES "users"("id"), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "completedBy" UUID REFERENCES "users"("id"), "completedAt" TIMESTAMPTZ(3),
  CHECK (num_nonnulls("repairTicketId","softwareRequestId") = 1),
  CHECK (num_nonnulls("dataConsentAt","consentReference") IN (0,2)),
  CHECK (num_nonnulls("completedBy","completedAt") = CASE WHEN "status" = 'PENDING' THEN 0 ELSE 2 END),
  -- A job that never ran (the customer refused) may be FAILED without consent; DONE may not.
  CONSTRAINT "software_jobs_consent" CHECK ("status" <> 'DONE' OR "serviceType" = 'SETUP' OR "dataConsentAt" IS NOT NULL));
CREATE INDEX ON "software_jobs" ("repairTicketId");
CREATE INDEX ON "software_jobs" ("softwareRequestId");

-- A recorded consent and a finished job never change.
CREATE FUNCTION software_jobs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."status" = 'PENDING'
     AND (OLD."dataConsentAt" IS NULL OR (NEW."dataConsentAt" = OLD."dataConsentAt" AND NEW."consentReference" = OLD."consentReference"))
     AND to_jsonb(NEW) - ARRAY['status','dataConsentAt','consentReference','completedBy','completedAt']
       = to_jsonb(OLD) - ARRAY['status','dataConsentAt','consentReference','completedBy','completedAt']
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'software job is immutable';
END $$;
CREATE TRIGGER software_jobs_immutable BEFORE UPDATE OR DELETE ON "software_jobs" FOR EACH ROW EXECUTE FUNCTION software_jobs_guard();
CREATE TRIGGER software_status_history_immutable BEFORE UPDATE OR DELETE ON "software_status_history" FOR EACH ROW EXECUTE FUNCTION repair_append_only();

ALTER TABLE "repair_estimates" ADD FOREIGN KEY ("softwareRequestId") REFERENCES "software_requests"("id");
CREATE UNIQUE INDEX "repair_estimates_one_pending_software" ON "repair_estimates" ("softwareRequestId") WHERE "status" = 'PENDING';
ALTER TABLE "invoices" ADD FOREIGN KEY ("softwareRequestId") REFERENCES "software_requests"("id");
ALTER TABLE "attachments" DROP CONSTRAINT "attachments_ownerType_check";
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_ownerType_check"
  CHECK ("ownerType" IN ('PAYMENT_PROOF','EXPENSE','DISBURSEMENT','REPAIR_TICKET','SOFTWARE_REQUEST'));
