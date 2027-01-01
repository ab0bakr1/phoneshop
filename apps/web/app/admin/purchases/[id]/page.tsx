'use client';
import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { formatShopDateTime, westernNumber } from '@phoneshop/shared';
import { api } from '../../../../lib/api';
import { formBody, useSave } from '../../../../lib/catalog';
import { fields } from '../../../../lib/billing';
import { usePayFields } from '../../../../lib/finance';
import { OrderForm, usePermissions } from '../../../../lib/purchases';
import { useUi } from '../../../../lib/ui';

interface Item { id: string; variantId: string; sku: string; name: string; stockType: 'SERIALIZED' | 'QUANTITY';
  quantity: string; received: string; unitCost: string }
interface Purchase {
  id: string; status: 'DRAFT' | 'ORDERED' | 'PARTIALLY_RECEIVED' | 'RECEIVED' | 'CLOSED' | 'CANCELLED'; statusReason: string | null;
  supplierId: string; supplier: string; supplierInvoiceNumber: string | null; currencyCode: 'YER' | 'USD'; totalAmount: string;
  totalAmountYER: string | null; receivedAmount: string; paidAmount: string; dueAmount: string; advanceAmount: string; items: Item[];
  receipts: { id: string; receivedAt: string; reversedAt: string | null; reversalReason: string | null;
    items: { purchaseItemId: string; quantity: string }[] }[];
}
interface Device { imei: string; serialNumber: string }

function ReceiptForm({ items, busy, onSave }: { items: Item[]; busy: boolean; onSave: (body: object) => Promise<boolean> }) {
  const { t } = useUi();
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [devices, setDevices] = useState<Record<string, Device[]>>({});
  const open = items.filter((i) => Number(i.quantity) > Number(i.received));
  const rows = (id: string) => Array.from({ length: counts[id] ?? 0 }, (_, n) => devices[id]?.[n] ?? { imei: '', serialNumber: '' });
  const set = (id: string, n: number, patch: Partial<Device>) =>
    setDevices({ ...devices, [id]: rows(id).map((d, i) => (i === n ? { ...d, ...patch } : d)) });
  const lines = open.filter((i) => counts[i.id]).map((i) => i.stockType === 'QUANTITY' ? { purchaseItemId: i.id, quantity: counts[i.id] }
    : { purchaseItemId: i.id, units: rows(i.id).map((d) => ({ imei: westernNumber(d.imei) || null, serialNumber: d.serialNumber.trim() || null })) });
  return (
    <form method="post" onSubmit={async (e) => {
      e.preventDefault();
      if (await onSave({ lines })) { setCounts({}); setDevices({}); }
    }}>
      {open.map((i) => {
        const max = Math.min(Number(i.quantity) - Number(i.received), i.stockType === 'SERIALIZED' ? 200 : 100000);
        return (
          <fieldset key={i.id}>
            <legend>{i.name} <bdi dir="ltr">{i.sku}</bdi></legend>
            <label>{i.stockType === 'SERIALIZED' ? t.deviceCount : t.quantity}
              <input type="number" min={0} max={max} step={1} value={counts[i.id] ?? ''}
                onChange={(e) => setCounts({ ...counts, [i.id]: Math.max(0, Math.min(max, Math.trunc(Number(e.target.value)))) })} /></label>
            {i.stockType === 'SERIALIZED' && rows(i.id).map((d, n) => (
              <div className="row" key={n}>
                <label>IMEI<input dir="ltr" inputMode="numeric" value={d.imei} onChange={(e) => set(i.id, n, { imei: e.target.value })} /></label>
                <label>Serial<input dir="ltr" maxLength={64} value={d.serialNumber} onChange={(e) => set(i.id, n, { serialNumber: e.target.value })} /></label>
              </div>
            ))}
          </fieldset>
        );
      })}
      <div className="row"><button disabled={busy || lines.length === 0}>{t.receiveNow}</button></div>
    </form>
  );
}

export default function PurchasePage() {
  const { t, locale } = useUi();
  const { id } = useParams<{ id: string }>();
  const permissions = usePermissions();
  const canManage = permissions.includes('purchases.manage');
  const pay = usePayFields();
  const [p, setP] = useState<Purchase | null>(null);
  const load = useCallback(async () => setP(await api<Purchase>('GET', `/purchases/${id}`)), [id]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  const alert = error && <p className="error" role="alert">{error}</p>;
  if (!p) return alert || <p>{t.loading}</p>;
  const money = (v: string) => <><bdi dir="ltr">{v}</bdi> {t[p.currencyCode]}</>;
  const withReason = (label: string, path: string) => (
    <details><summary>{label}</summary>
      <form method="post" onSubmit={(e) => save('POST', path, formBody(e))}>
        <label>{t.reason}<input name="reason" minLength={3} maxLength={300} required /></label>
        <div className="row"><button disabled={busy}>{label}</button></div>
      </form>
    </details>
  );
  const nameOf = (itemId: string) => p.items.find((i) => i.id === itemId)?.name;

  return (
    <>
      <h1>{p.supplier} <bdi dir="ltr">{p.supplierInvoiceNumber}</bdi></h1>
      <p>{t.status}: <strong>{t[p.status]}</strong> {p.statusReason}</p>
      <p>{t.total}: {money(p.totalAmount)}</p>
      {p.totalAmountYER && <p>{t.totalYER}: <bdi dir="ltr">{p.totalAmountYER}</bdi></p>}
      <p>{t.receivedValue}: {money(p.receivedAmount)}</p>
      <p>{t.paidToSupplier}: {money(p.paidAmount)}، {t.due}: {money(p.dueAmount)}{Number(p.advanceAmount) > 0 && <>، {t.advance}: {money(p.advanceAmount)}</>}</p>
      {alert}
      <div className="scroll"><table>
        <thead><tr><th>{t.products}</th><th>{t.ordered}</th><th>{t.received}</th><th>{t.unitCost}</th></tr></thead>
        <tbody>{p.items.map((i) => (
          <tr key={i.id}><td><a href={`/admin/stock/${i.variantId}`}>{i.name}</a> <bdi dir="ltr">{i.sku}</bdi></td>
            <td>{i.quantity}</td><td>{i.received}</td><td>{money(i.unitCost)}</td></tr>
        ))}</tbody>
      </table></div>

      {canManage && p.status === 'DRAFT' && <>
        <div className="row"><button disabled={busy} onClick={() => save('POST', `/purchases/${id}/order`, {})}>{t.confirmOrder}</button></div>
        <details><summary>{t.editDraft}</summary>
          <OrderForm busy={busy} onSave={(body) => save('PUT', `/purchases/${id}`, body)}
            initial={{ supplierId: p.supplierId, currencyCode: p.currencyCode, supplierInvoiceNumber: p.supplierInvoiceNumber,
              lines: p.items.map((i) => ({ variantId: i.variantId, label: `${i.name} / ${i.sku}`, quantity: String(Number(i.quantity)), unitCost: i.unitCost })) }} />
        </details>
      </>}
      {canManage && (p.status === 'ORDERED' || p.status === 'PARTIALLY_RECEIVED') && <>
        <h2>{t.receive}</h2>
        <ReceiptForm items={p.items} busy={busy} onSave={(body) => save('POST', `/purchases/${id}/receipts`, body)} />
      </>}
      {canManage && p.status === 'PARTIALLY_RECEIVED' && withReason(t.closeOrder, `/purchases/${id}/close`)}
      {canManage && (p.status === 'DRAFT' || p.status === 'ORDERED') && withReason(t.cancelOrder, `/purchases/${id}/cancel`)}

      {permissions.includes('disbursements.manage') && !['DRAFT', 'CANCELLED'].includes(p.status) && <details><summary>{t.pay}</summary>
        <form method="post" onSubmit={async (e) => {
          const form = e.currentTarget;
          if (await save('POST', '/disbursements', pay.body('PURCHASE', id, fields(e)))) form.reset();
        }}>{pay.inputs}<button disabled={busy}>{t.pay}</button></form>
      </details>}

      {p.receipts.length > 0 && <h2>{t.receipts}</h2>}
      {p.receipts.map((r) => (
        <section key={r.id}>
          <p>{formatShopDateTime(new Date(r.receivedAt), locale)} {r.reversedAt && <strong>{t.reversed}: {r.reversalReason}</strong>}</p>
          <ul>{r.items.map((x) => <li key={x.purchaseItemId}>{nameOf(x.purchaseItemId)}: {x.quantity}</li>)}</ul>
          {canManage && !r.reversedAt && withReason(t.reverse, `/purchase-receipts/${r.id}/reverse`)}
        </section>
      ))}
    </>
  );
}
