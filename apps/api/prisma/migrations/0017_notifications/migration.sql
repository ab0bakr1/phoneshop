CREATE TABLE "notifications" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(), "userId" UUID NOT NULL REFERENCES "users"("id"),
  "type" TEXT NOT NULL, "title" TEXT NOT NULL, "body" TEXT NOT NULL,
  "readAt" TIMESTAMPTZ(3), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now());
CREATE INDEX "notifications_user" ON "notifications"("userId", "createdAt" DESC);

-- Triggers: every code path that changes a status notifies, inside the same transaction.
CREATE FUNCTION notify_customer(customer UUID, kind TEXT, ar TEXT, en TEXT, ref TEXT) RETURNS void LANGUAGE sql AS $$
  INSERT INTO notifications ("userId", "type", "title", "body")
  SELECT u.id, kind, CASE WHEN u."preferredLanguage" = 'en' THEN en ELSE ar END, ref
  FROM customers c JOIN customer_accounts a ON a."customerId" = coalesce(c."mergedIntoCustomerId", c.id)
  JOIN users u ON u.id = a."userId" WHERE c.id = customer AND u."isActive" $$;

CREATE FUNCTION notify_status() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s TEXT := NEW."toStatus"; ar TEXT; en TEXT;
BEGIN
  ar := CASE s WHEN 'RECEIVED' THEN 'تم استلام جهازك' WHEN 'AWAITING_APPROVAL' THEN 'عرض سعر بانتظار موافقتك'
    WHEN 'READY' THEN 'جهازك جاهز للاستلام' WHEN 'DELIVERED' THEN 'تم تسليم جهازك' WHEN 'UNREPAIRABLE' THEN 'تعذر إصلاح جهازك'
    WHEN 'REJECTED' THEN 'أغلق الطلب لرفض التكلفة' WHEN 'CANCELLED' THEN 'ألغي طلبك' END;
  en := CASE s WHEN 'RECEIVED' THEN 'We received your device' WHEN 'AWAITING_APPROVAL' THEN 'A quote awaits your approval'
    WHEN 'READY' THEN 'Your device is ready' WHEN 'DELIVERED' THEN 'Your device was delivered' WHEN 'UNREPAIRABLE' THEN 'Your device cannot be repaired'
    WHEN 'REJECTED' THEN 'Request closed: cost declined' WHEN 'CANCELLED' THEN 'Your request was cancelled' END;
  IF ar IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'repair_status_history' THEN
    PERFORM notify_customer(t."customerId", 'repair.' || s, ar, en, t."ticketNumber") FROM repair_tickets t WHERE t.id = (to_jsonb(NEW)->>'repairTicketId')::uuid;
  ELSE
    PERFORM notify_customer(t."customerId", 'software.' || s, ar, en, t."requestNumber") FROM software_requests t WHERE t.id = (to_jsonb(NEW)->>'softwareRequestId')::uuid;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER notify_repair AFTER INSERT ON "repair_status_history" FOR EACH ROW EXECUTE FUNCTION notify_status();
CREATE TRIGGER notify_software AFTER INSERT ON "software_status_history" FOR EACH ROW EXECUTE FUNCTION notify_status();

CREATE FUNCTION notify_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM notify_customer(NEW."customerId", 'order.' || NEW.status,
    CASE NEW.status WHEN 'CONFIRMED' THEN 'تم تأكيد طلبك' WHEN 'COMPLETED' THEN 'تم تسليم طلبك' WHEN 'EXPIRED' THEN 'انتهت مهلة الحجز' ELSE 'ألغي طلبك' END,
    CASE NEW.status WHEN 'CONFIRMED' THEN 'Order confirmed' WHEN 'COMPLETED' THEN 'Order delivered' WHEN 'EXPIRED' THEN 'Reservation expired' ELSE 'Order cancelled' END,
    left(NEW.id::text, 8));
  RETURN NEW;
END $$;
CREATE TRIGGER notify_order AFTER UPDATE OF status ON "sales" FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.channel <> 'STORE') EXECUTE FUNCTION notify_order();
