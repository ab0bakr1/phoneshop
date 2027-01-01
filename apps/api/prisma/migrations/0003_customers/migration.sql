-- SRS 3.1, 14.1. Phone is deliberately NOT unique on customer files.
CREATE TABLE "customers" (
  "id" UUID PRIMARY KEY,
  "fullName" TEXT NOT NULL, "phoneNormalized" TEXT NOT NULL, "email" TEXT,
  "mergedIntoCustomerId" UUID REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "customers_not_merged_into_self" CHECK ("mergedIntoCustomerId" <> "id"));
CREATE INDEX "customers_phoneNormalized_idx" ON "customers" ("phoneNormalized");
CREATE INDEX "customers_mergedIntoCustomerId_idx" ON "customers" ("mergedIntoCustomerId");

CREATE TABLE "customer_addresses" (
  "id" UUID PRIMARY KEY,
  "customerId" UUID NOT NULL REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "address" TEXT NOT NULL, "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX "customer_addresses_customerId_idx" ON "customer_addresses" ("customerId");
CREATE UNIQUE INDEX "customer_addresses_one_default" ON "customer_addresses" ("customerId") WHERE "isDefault";

-- ERD 8 (14): one account per customer, one customer per user.
CREATE TABLE "customer_accounts" (
  "id" UUID PRIMARY KEY,
  "customerId" UUID NOT NULL REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "userId" UUID NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE);
CREATE UNIQUE INDEX "customer_accounts_customerId_key" ON "customer_accounts" ("customerId");
CREATE UNIQUE INDEX "customer_accounts_userId_key" ON "customer_accounts" ("userId");
