-- SRS 3.1: name search ignores hamza forms and ta marbuta. The stored name is not changed.
CREATE FUNCTION normalize_name(value text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT translate(lower(normalize(value, NFC)), 'أإآٱؤئة', 'ااااويه')
$$;
CREATE FUNCTION customers_set_name_search() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."nameSearch" := normalize_name(NEW."fullName");
  RETURN NEW;
END $$;
ALTER TABLE "customers" ADD COLUMN "nameSearch" TEXT NOT NULL DEFAULT '';
UPDATE "customers" SET "nameSearch" = normalize_name("fullName");
CREATE TRIGGER customers_name_search BEFORE INSERT OR UPDATE ON "customers"
  FOR EACH ROW EXECUTE FUNCTION customers_set_name_search();
