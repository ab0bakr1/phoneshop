'use client';
import { useEffect, useState } from 'react';
import { api } from './api';
import { CartLine, cleanCart, groupDigits } from './cart';
import { Tone, tone } from './progress';
import { Currency } from './billing';
import { useUi } from './ui';

const ar = {
  products: 'المنتجات', services: 'الخدمات', search: 'ابحث عن منتج', none: 'لا توجد نتائج.', add: 'أضف إلى السلة', added: 'أُضيف إلى السلة',
  out: 'غير متوفر', startsFrom: 'يبدأ من', cart: 'السلة', emptyCart: 'السلة فارغة.', remove: 'حذف', qty: 'الكمية', items: 'الأصناف',
  fulfil: 'طريقة الاستلام', pay: 'طريقة الدفع', recipient: 'اسم المستلم', recipientPhone: 'هاتف المستلم', address: 'العنوان',
  fee: 'رسوم التوصيل', tax: 'الضريبة', total: 'الإجمالي', place: 'تأكيد الطلب', loginFirst: 'سجّل الدخول لإتمام الطلب',
  register: 'حساب جديد', login: 'تسجيل الدخول', name: 'الاسم الكامل', phone: 'رقم الهاتف', password: 'كلمة المرور (8 أحرف على الأقل)',
  code: 'رمز التحقق المرسل إلى هاتفك', skip: 'المتابعة دون ربط الملف السابق', account: 'حسابي', orders: 'طلباتي', requests: 'طلبات الصيانة والبرمجة',
  logout: 'تسجيل الخروج', changePassword: 'تغيير كلمة المرور', addresses: 'عناويني', addAddress: 'حفظ العنوان', cancelOrder: 'إلغاء الطلب',
  expires: 'محجوز لك حتى', transfer: 'إرسال بيانات التحويل', bank: 'حساب المحل', reference: 'رقم العملية', when: 'وقت التحويل (توقيت عدن)',
  amount: 'المبلغ', proof: 'صورة الإثبات (JPG أو PNG أو PDF)', review: 'لا يُعد الدفع مؤكداً حتى يراجعه موظف.', uploadProof: 'رفع الإثبات',
  brand: 'الشركة المصنعة', model: 'الطراز', imei: 'IMEI (اختياري)', problem: 'وصف المشكلة', newRequest: 'طلب جديد', send: 'إرسال',
  repair: 'صيانة', software: 'برمجة', quote: 'عرض السعر', validUntil: 'صالح حتى', approve: 'أوافق على العرض', decline: 'أرفض العرض',
  cancelRequest: 'إلغاء الطلب', paid: 'المدفوع', invoice: 'الفاتورة', delivery: 'التوصيل', notes: 'ملاحظة',
  PICKUP: 'استلام من المحل', DELIVERY: 'توصيل', CASH: 'نقداً في المحل', CASH_ON_DELIVERY: 'عند الاستلام', BANK_TRANSFER: 'تحويل بنكي',
  PENDING_CONFIRMATION: 'بانتظار تأكيد المحل', CONFIRMED: 'مؤكد', COMPLETED: 'مكتمل', CANCELLED: 'ملغى', EXPIRED: 'انتهت مدة الحجز',
  PENDING: 'قيد المراجعة', OUT_FOR_DELIVERY: 'في الطريق', DELIVERED: 'تم التسليم', FAILED: 'تعذر التوصيل', REJECTED: 'مرفوض', REVERSED: 'معكوس',
  APPROVED: 'تمت الموافقة', SUPERSEDED: 'مستبدل', REQUESTED: 'بانتظار استلام الجهاز', RECEIVED: 'تم استلام الجهاز', DIAGNOSING: 'قيد الفحص',
  AWAITING_APPROVAL: 'بانتظار موافقتك', IN_REPAIR: 'قيد الإصلاح', IN_PROGRESS: 'قيد التنفيذ', TESTING: 'قيد الاختبار', READY: 'جاهز للاستلام',
  UNREPAIRABLE: 'تعذر الإصلاح', NEW: 'جديد', USED: 'مستعمل',
  available: 'متوفر', choose: 'اختر المواصفات', goCart: 'عرض السلة', maxQty: 'وصلت إلى الحد الأقصى لهذا الصنف (10).',
  maxLines: 'السلة ممتلئة (20 صنفاً).', browse: 'تصفح المنتجات', prev: 'السابق', next: 'التالي', page: 'صفحة', noImage: 'لا توجد صورة',
  less: 'إنقاص الكمية', more: 'زيادة الكمية', blocked: 'احذف الأصناف غير المتوفرة لإكمال الطلب.', subtotal: 'المجموع',
  summary: 'ملخص الطلب', finalNote: 'تقدير. يُحسب المبلغ النهائي عند تأكيد الطلب.', remaining: 'المتبقي', paymentStatus: 'الدفع',
  progress: 'مراحل الطلب', confirmCancel: 'نعم، ألغِ الطلب', keep: 'تراجع', confirmDecline: 'نعم، أرفض العرض',
  noOrders: 'لا توجد طلبات بعد.', noRequests: 'لا توجد طلبات صيانة أو برمجة بعد.', notifications: 'الإشعارات', order: 'طلب',
  notSent: 'لم يُرسل بعد', UNPAID: 'غير مدفوع', PARTIALLY_PAID: 'مدفوع جزئياً', PAID: 'مدفوع',
};
const en: typeof ar = {
  products: 'Products', services: 'Services', search: 'Search products', none: 'No results.', add: 'Add to cart', added: 'Added to cart',
  out: 'Unavailable', startsFrom: 'Starts from', cart: 'Cart', emptyCart: 'Your cart is empty.', remove: 'Remove', qty: 'Quantity', items: 'Items',
  fulfil: 'How to receive', pay: 'Payment method', recipient: 'Recipient name', recipientPhone: 'Recipient phone', address: 'Address',
  fee: 'Delivery fee', tax: 'Tax', total: 'Total', place: 'Place order', loginFirst: 'Sign in to place your order',
  register: 'Create account', login: 'Sign in', name: 'Full name', phone: 'Phone number', password: 'Password (8 characters or more)',
  code: 'Verification code sent to your phone', skip: 'Continue without linking the earlier file', account: 'My account', orders: 'My orders', requests: 'Repair and software requests',
  logout: 'Sign out', changePassword: 'Change password', addresses: 'My addresses', addAddress: 'Save address', cancelOrder: 'Cancel order',
  expires: 'Held for you until', transfer: 'Send transfer details', bank: 'Shop account', reference: 'Transaction reference', when: 'Transfer time (Aden time)',
  amount: 'Amount', proof: 'Proof (JPG, PNG or PDF)', review: 'Payment is not confirmed until an employee checks it.', uploadProof: 'Upload proof',
  brand: 'Manufacturer', model: 'Model', imei: 'IMEI (optional)', problem: 'Describe the problem', newRequest: 'New request', send: 'Send',
  repair: 'Repair', software: 'Software', quote: 'Quote', validUntil: 'Valid until', approve: 'Approve quote', decline: 'Decline quote',
  cancelRequest: 'Cancel request', paid: 'Paid', invoice: 'Invoice', delivery: 'Delivery', notes: 'Note',
  PICKUP: 'Pick up in the shop', DELIVERY: 'Delivery', CASH: 'Cash in the shop', CASH_ON_DELIVERY: 'Cash on delivery', BANK_TRANSFER: 'Bank transfer',
  PENDING_CONFIRMATION: 'Awaiting shop confirmation', CONFIRMED: 'Confirmed', COMPLETED: 'Completed', CANCELLED: 'Cancelled', EXPIRED: 'Reservation expired',
  PENDING: 'Under review', OUT_FOR_DELIVERY: 'On the way', DELIVERED: 'Delivered', FAILED: 'Delivery failed', REJECTED: 'Rejected', REVERSED: 'Reversed',
  APPROVED: 'Approved', SUPERSEDED: 'Replaced', REQUESTED: 'Awaiting your device', RECEIVED: 'Device received', DIAGNOSING: 'Diagnosing',
  AWAITING_APPROVAL: 'Awaiting your approval', IN_REPAIR: 'In repair', IN_PROGRESS: 'In progress', TESTING: 'Testing', READY: 'Ready for pickup',
  UNREPAIRABLE: 'Unrepairable', NEW: 'New', USED: 'Used',
  available: 'In stock', choose: 'Choose an option', goCart: 'View cart', maxQty: 'You reached the limit for this item (10).',
  maxLines: 'Your cart is full (20 items).', browse: 'Browse products', prev: 'Previous', next: 'Next', page: 'Page', noImage: 'No image',
  less: 'Decrease quantity', more: 'Increase quantity', blocked: 'Remove the unavailable items to place your order.', subtotal: 'Subtotal',
  summary: 'Order summary', finalNote: 'An estimate. The final amount is set when you place the order.', remaining: 'Remaining', paymentStatus: 'Payment',
  progress: 'Progress', confirmCancel: 'Yes, cancel it', keep: 'Keep it', confirmDecline: 'Yes, decline the quote',
  noOrders: 'No orders yet.', noRequests: 'No repair or software requests yet.', notifications: 'Notifications', order: 'Order',
  notSent: 'Not sent yet', UNPAID: 'Unpaid', PARTIALLY_PAID: 'Partly paid', PAID: 'Paid',
};
export type ShopKey = keyof typeof ar;
export const useShop = () => { const { locale, t } = useUi(); return { s: locale === 'ar' ? ar : en, t, locale }; };

export interface Variant { id: string; condition: 'NEW' | 'USED'; color: string | null; storage: string | null; priceYER: string | null; available: boolean }
export interface Product { id: string; name: string; brand: string | null; category: string; images: string[]; variants: Variant[] }

export type { CartLine };
/** Only ids and quantities are kept: prices always come from the server. */
export function readCart(): CartLine[] {
  try { return cleanCart(JSON.parse(localStorage.getItem('cart') ?? '[]')); } catch { return []; }
}
export function writeCart(lines: CartLine[]) {
  try { localStorage.setItem('cart', JSON.stringify(lines)); } catch {}
  window.dispatchEvent(new Event('cart'));
}

/** Items in the cart, kept current in this tab and others. */
export function useCartCount() {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const sync = () => setCount(readCart().reduce((n, l) => n + l.quantity, 0));
    sync();
    window.addEventListener('cart', sync); window.addEventListener('storage', sync);
    return () => { window.removeEventListener('cart', sync); window.removeEventListener('storage', sync); };
  }, []);
  return count;
}

export const Price = ({ value, currency = 'YER' }: { value: string; currency?: Currency }) => {
  const { t } = useUi();
  return <span className="price"><bdi dir="ltr">{groupDigits(value)}</bdi> {t[currency]}</span>;
};

export const Badge = ({ status, label, as }: { status: string; label?: string; as?: Tone }) => {
  const { s } = useShop();
  return <span className="badge" data-tone={as ?? tone(status)}>{label ?? s[status as ShopKey]}</span>;
};

/** Each part is isolated, so an Arabic color inside an English line does not reorder "256GB". */
export function VariantName({ v }: { v: Variant }) {
  const { s } = useShop();
  return <>{[s[v.condition], v.color, v.storage].filter(Boolean).map((part, n) => <span key={n}>{n > 0 && ' '}<bdi>{part}</bdi></span>)}</>;
}

export function Steps({ steps }: { steps: { status: string; done: boolean; current: boolean }[] }) {
  const { s } = useShop();
  if (!steps.length) return null;
  return (
    <ol className="steps" aria-label={s.progress}>
      {steps.map((x) => <li key={x.status} data-done={x.done || undefined} aria-current={x.current ? 'step' : undefined}>{s[x.status as ShopKey]}</li>)}
    </ol>
  );
}

export function useLoad<T>(path: string) {
  const { t } = useUi();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  useEffect(() => { api<T>('GET', path).then((d) => { setData(d); setError(''); }).catch((e) => setError(e.message || t.failed)); }, [path, version, t]);
  return { data, error, reload: async () => setVersion((v) => v + 1) };
}

export interface OrderView {
  id: string; status: 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED'; createdAt: string; expiresAt: string | null;
  fulfillmentMethod: 'PICKUP' | 'DELIVERY'; paymentMethod: 'CASH' | 'CASH_ON_DELIVERY' | 'BANK_TRANSFER';
  customerName: string; customerPhone: string; taxTotal: string; deliveryFee: string; totalAmount: string; cancellationReason: string | null;
  items: { name: string; color: string | null; storage: string | null; quantity: string; unitPrice: string }[];
  delivery: { status: ShopKey; recipientName: string; recipientPhone: string; addressSnapshot: string; notes: string | null } | null;
  invoice: { id: string; invoiceNumber: string; status: string; paidAmount: string; remainingAmount: string } | null;
  transfers: { id: string; status: ShopKey; amount: string; currencyCode: 'YER' | 'USD'; transactionReference?: string; hasProof: boolean; rejectionReason: string | null }[];
}

export function OrderDetails({ order }: { order: OrderView }) {
  const { s } = useShop();
  return (
    <>
      <div className="scroll"><table><tbody>
        {order.items.map((i, n) => <tr key={n}><td>{i.name} {i.color} {i.storage}</td><td><bdi dir="ltr">{i.quantity} × {groupDigits(i.unitPrice)}</bdi></td></tr>)}
        <tr><td>{s.tax}</td><td><Price value={order.taxTotal} /></td></tr>
        <tr><td>{s.fee}</td><td><Price value={order.deliveryFee} /></td></tr>
        <tr><th>{s.total}</th><th><Price value={order.totalAmount} /></th></tr>
      </tbody></table></div>
      <p>{s[order.fulfillmentMethod]}: {s[order.paymentMethod]}</p>
      {order.delivery && <p>{s.delivery}: {order.delivery.status === 'PENDING' ? s.notSent : s[order.delivery.status]}. {order.delivery.recipientName} <bdi dir="ltr">{order.delivery.recipientPhone}</bdi>,
        {' '}{order.delivery.addressSnapshot}{order.delivery.notes && ` (${order.delivery.notes})`}</p>}
      {order.cancellationReason && <p>{s.notes}: {order.cancellationReason}</p>}
      {order.transfers.map((x) => <p key={x.id}><Price value={x.amount} currency={x.currencyCode} /> <bdi dir="ltr">{x.transactionReference}</bdi>: {s[x.status]}
        {x.rejectionReason && ` (${x.rejectionReason})`}</p>)}
    </>
  );
}
