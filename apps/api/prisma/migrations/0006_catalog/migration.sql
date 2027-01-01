-- SRS 5.1, 5.4. Catalog rows are never deleted by the application; they are deactivated.
CREATE TABLE "categories" (
  "id" UUID PRIMARY KEY, "name" TEXT NOT NULL,
  "parentId" UUID REFERENCES "categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE);
CREATE UNIQUE INDEX "categories_name_per_parent" ON "categories"
  (coalesce("parentId", '00000000-0000-0000-0000-000000000000'::uuid), normalize_name("name"));
CREATE TABLE "brands" ("id" UUID PRIMARY KEY, "name" TEXT NOT NULL);
CREATE UNIQUE INDEX "brands_name_unique" ON "brands" (normalize_name("name"));

CREATE TABLE "products" (
  "id" UUID PRIMARY KEY,
  "categoryId" UUID NOT NULL REFERENCES "categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "brandId" UUID REFERENCES "brands"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "name" TEXT NOT NULL, "nameSearch" TEXT NOT NULL DEFAULT '', "productType" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "products_type_check" CHECK ("productType" IN ('PHONE','ACCESSORY','SPARE_PART')));

CREATE TABLE "product_variants" (
  "id" UUID PRIMARY KEY,
  "productId" UUID NOT NULL REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sku" TEXT NOT NULL, "stockType" TEXT NOT NULL, "condition" TEXT NOT NULL DEFAULT 'NEW', "color" TEXT, "storage" TEXT,
  "salePrice" DECIMAL(18,2) NOT NULL,
  "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT "variants_stock_type_check" CHECK ("stockType" IN ('SERIALIZED','QUANTITY')),
  CONSTRAINT "variants_condition_check" CHECK ("condition" IN ('NEW','USED')),
  CONSTRAINT "variants_price_check" CHECK ("salePrice" > 0 AND ("currencyCode" <> 'YER' OR "salePrice" = trunc("salePrice"))));
CREATE UNIQUE INDEX "product_variants_sku_key" ON "product_variants" ("sku");
CREATE INDEX "product_variants_productId_idx" ON "product_variants" ("productId");

-- The stock type follows the product type, and the product type cannot change.
CREATE FUNCTION variants_set_stock_type() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT CASE WHEN "productType" = 'PHONE' THEN 'SERIALIZED' ELSE 'QUANTITY' END INTO NEW."stockType"
    FROM "products" WHERE "id" = NEW."productId";
  RETURN NEW;
END $$;
CREATE TRIGGER variants_stock_type BEFORE INSERT OR UPDATE ON "product_variants"
  FOR EACH ROW EXECUTE FUNCTION variants_set_stock_type();
CREATE FUNCTION products_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."productType" <> OLD."productType" THEN RAISE EXCEPTION 'productType cannot change'; END IF;
  NEW."nameSearch" := normalize_name(NEW."name");
  RETURN NEW;
END $$;
CREATE TRIGGER products_guard BEFORE INSERT OR UPDATE ON "products" FOR EACH ROW EXECUTE FUNCTION products_guard();

-- SRS 14.2. No API adds units yet: they arrive with receiving (unit 6) and buyback (unit 12).
-- The status values are defined with the stock unit (unit 5).
CREATE TABLE "product_units" (
  "id" UUID PRIMARY KEY,
  "variantId" UUID NOT NULL REFERENCES "product_variants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "imei" TEXT, "serialNumber" TEXT, "status" TEXT NOT NULL,
  "branchId" UUID NOT NULL REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "units_imei_digits" CHECK ("imei" ~ '^[0-9]+$'));
CREATE UNIQUE INDEX "product_units_imei_unique" ON "product_units" ("imei") WHERE "imei" IS NOT NULL;
CREATE INDEX "product_units_variantId_idx" ON "product_units" ("variantId");
CREATE FUNCTION units_require_serialized() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT "stockType" FROM "product_variants" WHERE "id" = NEW."variantId") <> 'SERIALIZED' THEN
    RAISE EXCEPTION 'only SERIALIZED variants have units';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER units_serialized BEFORE INSERT OR UPDATE ON "product_units"
  FOR EACH ROW EXECUTE FUNCTION units_require_serialized();

CREATE TABLE "services" (
  "id" UUID PRIMARY KEY, "code" TEXT NOT NULL, "nameAr" TEXT NOT NULL, "nameEn" TEXT NOT NULL, "description" TEXT,
  "serviceType" TEXT NOT NULL, "price" DECIMAL(18,2) NOT NULL,
  "currencyCode" TEXT NOT NULL REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT "services_type_check" CHECK ("serviceType" IN ('REPAIR','SOFTWARE')),
  CONSTRAINT "services_price_check" CHECK ("price" > 0 AND ("currencyCode" <> 'YER' OR "price" = trunc("price"))));
CREATE UNIQUE INDEX "services_code_key" ON "services" ("code");

CREATE TABLE "product_price_history" (
  "id" UUID PRIMARY KEY,
  "variantId" UUID NOT NULL REFERENCES "product_variants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "oldPrice" DECIMAL(18,2), "newPrice" DECIMAL(18,2) NOT NULL, "oldCurrencyCode" TEXT, "newCurrencyCode" TEXT NOT NULL,
  "effectiveAt" TIMESTAMPTZ(3) NOT NULL,
  "changedBy" UUID NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "product_price_old_pair" CHECK (("oldPrice" IS NULL) = ("oldCurrencyCode" IS NULL)));
CREATE INDEX "product_price_history_variantId_effectiveAt_idx" ON "product_price_history" ("variantId", "effectiveAt");
CREATE TABLE "service_price_history" (
  "id" UUID PRIMARY KEY,
  "serviceId" UUID NOT NULL REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "oldPrice" DECIMAL(18,2), "newPrice" DECIMAL(18,2) NOT NULL, "oldCurrencyCode" TEXT, "newCurrencyCode" TEXT NOT NULL,
  "effectiveAt" TIMESTAMPTZ(3) NOT NULL,
  "changedBy" UUID NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "service_price_old_pair" CHECK (("oldPrice" IS NULL) = ("oldCurrencyCode" IS NULL)));
CREATE INDEX "service_price_history_serviceId_effectiveAt_idx" ON "service_price_history" ("serviceId", "effectiveAt");

CREATE FUNCTION forbid_price_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'price history is append-only';
END $$;
CREATE TRIGGER product_price_history_no_change BEFORE UPDATE OR DELETE ON "product_price_history"
  FOR EACH ROW EXECUTE FUNCTION forbid_price_history_change();
CREATE TRIGGER product_price_history_no_truncate BEFORE TRUNCATE ON "product_price_history"
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_price_history_change();
CREATE TRIGGER service_price_history_no_change BEFORE UPDATE OR DELETE ON "service_price_history"
  FOR EACH ROW EXECUTE FUNCTION forbid_price_history_change();
CREATE TRIGGER service_price_history_no_truncate BEFORE TRUNCATE ON "service_price_history"
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_price_history_change();
