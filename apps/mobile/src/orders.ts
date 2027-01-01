/** SRS 6.2, 14.5: the same action keeps its Idempotency-Key until the server gives a definite answer. */
export function createSubmit(uuid: () => string, request: <T>(m: string, p: string, b?: object, h?: Record<string, string>) => Promise<T>) {
  const keys = new Map<string, string>();
  return async <T>(path: string, body: object = {}, fingerprint = JSON.stringify(body)) => {
    const id = path + fingerprint;
    const key = keys.get(id) ?? uuid();
    keys.set(id, key);
    try {
      const result = await request<T>('POST', path, body, { 'idempotency-key': key });
      keys.delete(id);
      return result;
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status && status < 500) keys.delete(id); // rejected: nothing was done
      throw e;
    }
  };
}

export type Delivery = { recipientName: string; recipientPhone: string; address: string };
/** SRS 6.1, 7.1: channel MOBILE_APP; cash at the shop for pickup, on delivery otherwise. */
export const orderBody = (cart: Record<string, number>, bank: boolean, delivery?: Delivery) => ({
  channel: 'MOBILE_APP', fulfillmentMethod: delivery ? 'DELIVERY' : 'PICKUP',
  paymentMethod: bank ? 'BANK_TRANSFER' : delivery ? 'CASH_ON_DELIVERY' : 'CASH', ...(delivery && { delivery }),
  items: Object.entries(cart).sort().map(([variantId, quantity]) => ({ variantId, quantity })),
});

/** SRS 4.3: typed in Asia/Aden (UTC+3, no DST), sent with its offset. */
export const adenIso = (v: string) => v.trim().replace(' ', 'T') + ':00+03:00';

const STATUS: Record<string, string> = {
  PENDING_CONFIRMATION: 'بانتظار التأكيد', CONFIRMED: 'مؤكد', OUT_FOR_DELIVERY: 'خرج للتوصيل', COMPLETED: 'مكتمل', CANCELLED: 'ملغى', EXPIRED: 'منتهي',
  PENDING: 'قيد المراجعة', REQUESTED: 'مطلوب', RECEIVED: 'مستلم', DIAGNOSING: 'قيد الفحص', AWAITING_APPROVAL: 'بانتظار موافقتك', APPROVED: 'معتمد',
  IN_REPAIR: 'قيد الإصلاح', IN_PROGRESS: 'قيد التنفيذ', TESTING: 'قيد الاختبار', READY: 'جاهز للاستلام', DELIVERED: 'تم التسليم', REJECTED: 'مرفوض', UNREPAIRABLE: 'تعذر الإصلاح',
};
export const statusLabel = (code: string, ar: boolean) => (ar && STATUS[code]) || code.toLowerCase().replace(/_/g, ' ');
