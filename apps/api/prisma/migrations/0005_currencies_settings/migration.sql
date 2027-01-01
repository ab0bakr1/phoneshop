-- SRS 4.1, ERD 7. The list matches CURRENCY_DECIMALS in packages/shared/src/money.ts.
CREATE TABLE "currencies" ("code" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "decimalPlaces" INTEGER NOT NULL);
INSERT INTO "currencies" VALUES ('YER', 'ريال يمني', 0), ('USD', 'دولار أمريكي', 2);

CREATE TABLE "exchange_rates" (
  "id" UUID PRIMARY KEY,
  "fromCurrency" TEXT NOT NULL REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "toCurrency" TEXT NOT NULL REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "rate" DECIMAL(18,6) NOT NULL,
  "approvedBy" UUID NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "effectiveAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "exchange_rates_positive" CHECK ("rate" > 0),
  CONSTRAINT "exchange_rates_to_base" CHECK ("toCurrency" = 'YER' AND "fromCurrency" <> 'YER'));
CREATE UNIQUE INDEX "exchange_rates_fromCurrency_effectiveAt_key" ON "exchange_rates" ("fromCurrency", "effectiveAt");

-- Append-only: a mistake is corrected by a new rate.
CREATE FUNCTION forbid_exchange_rate_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'exchange_rates is append-only';
END $$;
CREATE TRIGGER exchange_rates_no_change BEFORE UPDATE OR DELETE ON "exchange_rates"
  FOR EACH ROW EXECUTE FUNCTION forbid_exchange_rate_change();
CREATE TRIGGER exchange_rates_no_truncate BEFORE TRUNCATE ON "exchange_rates"
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_exchange_rate_change();

-- Gap D. A missing row means the default in packages/shared/src/settings.ts.
CREATE TABLE "system_settings" (
  "id" UUID PRIMARY KEY,
  "key" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "updatedBy" UUID NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL);
CREATE UNIQUE INDEX "system_settings_key_key" ON "system_settings" ("key");
