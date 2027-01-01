import { File } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import { useEffect, useState } from 'react';
import type { Ui } from './Customer';
import { adenIso } from './orders';

type Order = { id: string; status: string; paymentMethod: string; totalAmount: string; deliveryFee: string; taxTotal: string;
  items: { name: string; quantity: string; unitPrice: string }[]; delivery: null | { status: string; addressSnapshot: string };
  invoice: null | { invoiceNumber: string; paidAmount: string; remainingAmount: string };
  transfers: { id: string; status: string; amount: string; currencyCode: string; hasProof: boolean; rejectionReason: string | null }[] };
type Bank = { id: string; bankName: string; accountName: string; accountNumber: string };

export function OrderDetail({ ui, id, back }: { ui: Ui; id: string; back: () => void }) {
  const { L, text, button, input, run, get, submit, status } = ui;
  const [o, setO] = useState<Order | null>(null), [banks, setBanks] = useState<Bank[]>([]);
  const [bank, setBank] = useState(''), [ref, setRef] = useState(''), [amount, setAmount] = useState(''), [at, setAt] = useState('');
  const [currency, setCurrency] = useState<'YER' | 'USD'>('YER');
  const path = `/shop/me/orders/${id}`;
  const load = async () => {
    const next = await get<Order>(path);
    setO(next);
    if (next.paymentMethod === 'BANK_TRANSFER') setBanks(await get<Bank[]>('/shop/me/bank-accounts'));
  };
  useEffect(() => run(load), [id]);

  // SRS 7.2: a proof is only a claim until an employee verifies it.
  const upload = (paymentId: string) => run(async () => {
    const picked = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.7 });
    const asset = picked.assets?.[0];
    if (!asset) return;
    const form = new FormData();
    form.append('file', new File(asset.uri) as unknown as Blob, asset.fileName ?? 'proof.jpg');
    await submit(`${path}/transfers/${paymentId}/proof`, form, asset.uri);
    await load();
  });

  return <>
    {button(L('رجوع', 'Back'), back, undefined, 'quiet')}
    {o && <>
      {text(status(o.status))}
      {o.items.map((i, n) => text(`${i.name} × ${i.quantity} — ${i.unitPrice} YER`, `i${n}`))}
      {text(`${L('التوصيل', 'Delivery')}: ${o.deliveryFee} · ${L('الضريبة', 'Tax')}: ${o.taxTotal} · ${L('الإجمالي', 'Total')}: ${o.totalAmount} YER`)}
      {o.delivery && text(`${o.delivery.addressSnapshot} — ${status(o.delivery.status)}`)}
      {o.invoice && text(`${o.invoice.invoiceNumber} · ${L('المدفوع', 'Paid')}: ${o.invoice.paidAmount} · ${L('المتبقي', 'Remaining')}: ${o.invoice.remainingAmount}`)}
      {o.transfers.map((p) => [
        text(`${L('تحويل', 'Transfer')} ${p.amount} ${p.currencyCode} — ${status(p.status)} ${p.rejectionReason ?? ''}`, p.id),
        p.status === 'PENDING' && !p.hasProof && button(L('ارفع صورة الإثبات', 'Upload proof image'), () => upload(p.id), `u${p.id}`),
      ])}
      {o.status === 'CONFIRMED' && o.paymentMethod === 'BANK_TRANSFER' && <>
        {banks.map((b) => button(`${bank === b.id ? '✓ ' : ''}${b.bankName} — ${b.accountName} — ${b.accountNumber}`, () => setBank(b.id), b.id))}
        {input(ref, setRef, L('رقم العملية', 'Transaction reference'))}{input(amount, setAmount, L('المبلغ', 'Amount'))}
        {button(currency, () => setCurrency(currency === 'YER' ? 'USD' : 'YER'))}
        {input(at, setAt, L('وقت التحويل 2026-12-30 14:00', 'Transfer time 2026-12-30 14:00'))}
        {!!(bank && ref && amount && at) && button(L('سجّل التحويل', 'Record transfer'), () => run(async () => {
          await submit(`${path}/transfers`, { bankAccountId: bank, transactionReference: ref, amount, currencyCode: currency, transferredAt: adenIso(at) });
          setRef(''); setAmount(''); setAt(''); await load(); }))}
      </>}
      {o.status === 'PENDING_CONFIRMATION' && button(L('إلغاء الطلب', 'Cancel order'), () => run(async () => {
        await submit(`${path}/cancel`); await load(); }), undefined, 'danger')}
    </>}
  </>;
}
