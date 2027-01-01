-- Deferred to commit, when the payment's allocations exist.
CREATE FUNCTION notify_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN IF OLD.status = NEW.status THEN RETURN NULL; END IF; END IF;
  PERFORM notify_customer(x."customerId", 'payment.' || NEW.status,
    CASE NEW.status WHEN 'CONFIRMED' THEN 'تم تأكيد دفعتك' ELSE 'رُفض إثبات التحويل' END,
    CASE NEW.status WHEN 'CONFIRMED' THEN 'Payment confirmed' ELSE 'Transfer proof rejected' END,
    NEW.amount || ' ' || NEW."currencyCode")
  FROM (SELECT DISTINCT i."customerId" FROM payment_allocations a JOIN invoices i ON i.id = a."invoiceId" WHERE a."paymentId" = NEW.id) x;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER notify_payment AFTER INSERT OR UPDATE OF status ON "payments" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.status IN ('CONFIRMED','REJECTED')) EXECUTE FUNCTION notify_payment();

CREATE FUNCTION notify_warranty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN IF NOT (OLD."voidedAt" IS NULL AND NEW."voidedAt" IS NOT NULL) THEN RETURN NEW; END IF; END IF;
  PERFORM notify_customer(x.customer, CASE TG_OP WHEN 'INSERT' THEN 'warranty.STARTED' ELSE 'warranty.VOIDED' END,
    CASE TG_OP WHEN 'INSERT' THEN 'بدأ ضمانك' ELSE 'انتهى ضمانك' END,
    CASE TG_OP WHEN 'INSERT' THEN 'Your warranty started' ELSE 'Your warranty ended' END,
    to_char(NEW."endsAt" AT TIME ZONE 'Asia/Aden', 'YYYY-MM-DD'))
  FROM (SELECT s."customerId" AS customer FROM sale_items si JOIN sales s ON s.id = si."saleId" WHERE si.id = NEW."saleItemId"
        UNION ALL SELECT "customerId" FROM repair_tickets WHERE id = NEW."repairTicketId") x;
  RETURN NEW;
END $$;
CREATE TRIGGER notify_warranty AFTER INSERT OR UPDATE OF "voidedAt" ON "warranties" FOR EACH ROW EXECUTE FUNCTION notify_warranty();
