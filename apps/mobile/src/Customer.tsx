import { useEffect, useState, type ReactNode } from 'react';
import { Image } from 'react-native';
import { OrderDetail } from './OrderDetail';
import { customerTabs } from './menu';
import { orderBody } from './orders';

export interface Ui {
  L: (ar: string, en: string) => string;
  text: (s: string, key?: string) => ReactNode;
  button: (label: string, press: () => void, key?: string, tone?: 'quiet' | 'danger') => ReactNode;
  input: (value: string, set: (v: string) => void, hint: string) => ReactNode;
  run: (work: () => Promise<unknown>) => void;
  get: <T>(path: string) => Promise<T>;
  submit: <T>(path: string, body?: object, fingerprint?: string) => Promise<T>;
  status: (code: string) => string;
  imageUrl: (id: string) => string;
}
type Product = { id: string; name: string; images: string[]; variants: { id: string; color?: string; storage?: string; priceYER: string | null; available: boolean }[] };
type Order = { id: string; status: string; totalAmount: string };
type Row = { id: string; kind: string; number: string; status: string; device: string };
type Detail = Row & { estimate: null | { id: string; totalAmount: string; currencyCode: string; expired: boolean;
  items: { description: string; quantity: string; unitPrice: string; discountAmount: string }[] } };

type Service = { id: string; nameAr: string; nameEn: string; description: string | null; price: string; currencyCode: string };
const TABS = { shop: ['المتجر', 'Shop'], services: ['الخدمات', 'Services'], orders: ['طلباتي', 'My orders'], requests: ['الصيانة والبرمجة', 'Repairs & software'], notifications: ['الإشعارات', 'Notifications'] } as const;

export function Customer({ ui, guest, signIn }: { ui: Ui; guest: boolean; signIn: () => void }) {
  const { L, text, button, input, run, get, submit, status } = ui;
  const [page, setPage] = useState(1), [orderId, setOrderId] = useState('');
  const [bank, setBank] = useState(false), [delivery, setDelivery] = useState(false), [fee, setFee] = useState('');
  const [to_, setTo] = useState(''), [phone, setPhone] = useState(''), [address, setAddress] = useState('');
  const [kind, setKind] = useState<'repair' | 'software'>('repair');
  const [tab, setTab] = useState<keyof typeof TABS>('shop');
  const [services, setServices] = useState<Service[]>([]), [saved, setSaved] = useState<{ id: string; address: string }[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [rows, setRows] = useState<Row[]>([]);
  const [notes, setNotes] = useState<{ id: string; title: string; body: string }[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [cart, setCart] = useState<Record<string, number>>({});
  const [q, setQ] = useState(''), [brand, setBrand] = useState(''), [model, setModel] = useState(''), [problem, setProblem] = useState('');

  const load = async (to = tab, n = 1) => {
    const add = <T,>(rows: T[]) => (old: T[]) => (n === 1 ? rows : [...old, ...rows]);
    if (to === 'shop') setProducts(add(await get<Product[]>(`/shop/products?q=${encodeURIComponent(q.trim())}&page=${n}`)));
    if (to === 'orders') setOrders(add(await get<Order[]>(`/shop/me/orders?page=${n}`)));
    if (to === 'requests') setRows(await get<Row[]>('/shop/me/requests'));
    if (to === 'notifications') setNotes(await get('/notifications'));
    if (to === 'services') setServices(await get<Service[]>('/shop/services'));
    setPage(n);
  };
  const open = async (r: Row) => setDetail(await get<Detail>(`/shop/me/requests/${r.kind}/${r.id}`));
  useEffect(() => { setDetail(null); setOrderId(''); run(() => load(tab)); }, [tab]);
  const count = Object.keys(cart).length;
  const e = detail?.estimate;

  return <>
    {customerTabs(guest).map((k) => button(L(TABS[k][0], TABS[k][1]), () => setTab(k), k, k === tab ? undefined : 'quiet'))}
    {tab === 'notifications' && notes.map((n) => text(`${n.title} — ${n.body}`, n.id))}
    {tab === 'services' && services.map((v) => text(`${L(v.nameAr, v.nameEn)} — ${L('يبدأ من', 'From')} ${v.price} ${v.currencyCode}\n${v.description ?? ''}`, v.id))}

    {tab === 'shop' && <>
      {input(q, setQ, L('بحث', 'Search'))}{button(L('ابحث', 'Find'), () => run(() => load()))}
      {products.flatMap((p) => [
        p.images[0] && <Image key={p.id} source={{ uri: ui.imageUrl(p.images[0]) }} style={{ height: 140 }} resizeMode="contain" />,
        ...p.variants.map((v) => {
          const label = `${p.name} ${v.color ?? ''} ${v.storage ?? ''} — ${v.priceYER ?? '—'} YER`;
          if (!v.available || !v.priceYER) return text(`${label} (${L('غير متاح', 'unavailable')})`, v.id);
          // tap adds one; after 10 the item leaves the cart
          return button(`${cart[v.id] ? `✓${cart[v.id]} ` : '+ '}${label}`, () => setCart(({ [v.id]: had = 0, ...rest }) =>
            (had >= 10 ? rest : { ...rest, [v.id]: had + 1 })), v.id);
        }),
      ])}
      {products.length === page * 24 && button(L('المزيد', 'More'), () => run(() => load('shop', page + 1)))}
      {count > 0 && guest && button(L('سجّل الدخول لإتمام الطلب', 'Sign in to order'), signIn)}
      {count > 0 && !guest && <>
        {button(L('تفريغ السلة', 'Empty cart'), () => setCart({}), undefined, 'danger')}
        {button(delivery ? L('✓ توصيل', '✓ Delivery') : L('✓ استلام من المحل', '✓ Pickup'), () => { setDelivery(!delivery);
          run(async () => {
            setFee((await get<{ deliveryFeeYER: string }>('/shop/checkout-info')).deliveryFeeYER);
            setSaved((await get<{ addresses: { id: string; address: string }[] }>('/shop/me')).addresses); }); })}
        {delivery && <>{text(`${L('رسوم التوصيل', 'Delivery fee')}: ${fee} YER`)}
          {input(to_, setTo, L('اسم المستلم', 'Recipient'))}{input(phone, setPhone, L('هاتف المستلم', 'Recipient phone'))}{saved.map((x) => button(`${address === x.address ? '✓ ' : ''}${x.address}`, () => setAddress(x.address), x.id))}
          {input(address, setAddress, L('العنوان', 'Address'))}
          {!!address.trim() && !saved.some((x) => x.address === address.trim()) && button(L('احفظ هذا العنوان', 'Save this address'), () => run(async () => {
            await submit('/shop/me/addresses', { address: address.trim() });
            setSaved((await get<{ addresses: { id: string; address: string }[] }>('/shop/me')).addresses); }))}</>}
        {button(bank ? L('✓ تحويل بنكي', '✓ Bank transfer') : L('✓ نقداً', '✓ Cash'), () => setBank(!bank))}
        {button(L('تأكيد الطلب', 'Place order'), () => run(async () => {
          const body = orderBody(cart, bank, delivery ? { recipientName: to_, recipientPhone: phone, address } : undefined);
          await submit('/shop/me/orders', body); setCart({}); setTab('orders'); }))}
      </>}
    </>}

    {tab === 'orders' && (orderId ? <OrderDetail ui={ui} id={orderId} back={() => { setOrderId(''); run(() => load()); }} /> : <>
      {orders.map((o) => button(`${o.totalAmount} YER — ${status(o.status)}`, () => setOrderId(o.id), o.id))}
      {orders.length === page * 20 && button(L('المزيد', 'More'), () => run(() => load('orders', page + 1)))}
    </>)}

    {tab === 'requests' && !detail && <>
      {input(brand, setBrand, L('ماركة الجهاز', 'Brand'))}{input(model, setModel, L('الطراز', 'Model'))}{input(problem, setProblem, L('المشكلة', 'Problem'))}
      {button(kind === 'repair' ? L('✓ صيانة', '✓ Repair') : L('✓ برمجة', '✓ Software'), () => setKind(kind === 'repair' ? 'software' : 'repair'))}
      {button(L('إرسال الطلب', 'Send request'), () => run(async () => {
        await submit(`/shop/me/requests/${kind}`, { channel: 'MOBILE_APP', deviceBrand: brand, deviceModel: model, problemDescription: problem });
        setBrand(''); setModel(''); setProblem(''); await load(); }))}
      {rows.map((r) => button(`${r.number} — ${r.device} — ${status(r.status)}`, () => run(() => open(r)), r.id))}
    </>}

    {tab === 'requests' && detail && <>
      {button(L('رجوع', 'Back'), () => setDetail(null), undefined, 'quiet')}
      {text(`${detail.number} — ${status(detail.status)}`)}
      {detail.status === 'REQUESTED' && button(L('إلغاء الطلب', 'Cancel request'), () => run(async () => {
        await submit(`/shop/me/requests/${detail.kind}/${detail.id}/cancel`); await open(detail); }), undefined, 'danger')}
      {e?.items.map((i, n) => text(`${i.description}: ${i.quantity} × ${i.unitPrice} (-${i.discountAmount})`, String(n)))}
      {e && text(`${L('الإجمالي', 'Total')}: ${e.totalAmount} ${e.currencyCode}`)}
      {e && detail.status === 'AWAITING_APPROVAL' && (e.expired ? text(L('انتهت صلاحية العرض', 'Quote expired')) : <>
        {button(L('أوافق على العرض', 'Approve quote'), () => run(async () => {
          await submit(`/shop/me/requests/${detail.kind}/${detail.id}/approve`, { estimateId: e.id, channel: 'MOBILE_APP' });
          await open(detail); }))}
        {button(L('أرفض', 'Decline'), () => run(async () => {
          await submit(`/shop/me/requests/${detail.kind}/${detail.id}/decline`, { estimateId: e.id }); await open(detail); }), undefined, 'danger')}
      </>)}
    </>}
  </>;
}
