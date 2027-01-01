'use client';
import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { api } from '../../../../lib/api';
import { Money, ReasonAction } from '../../../../lib/billing';
import { useSave } from '../../../../lib/catalog';
import { usePermissions } from '../../../../lib/purchases';
import { OrderDetails, OrderView } from '../../../../lib/shop';
import { useUi } from '../../../../lib/ui';

export default function OrderPage() {
  const { t } = useUi();
  const { id } = useParams<{ id: string }>();
  const permissions = usePermissions();
  const [row, setRow] = useState<OrderView | null>(null);
  const [cash, setCash] = useState(false);
  const load = useCallback(async () => setRow(await api<OrderView>('GET', `/orders/${id}`)), [id]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  if (!row) return error ? <p className="error" role="alert">{error}</p> : <p>{t.loading}</p>;

  const post = (action: string, body: object = {}) => save('POST', `/orders/${id}/${action}`, body);
  const confirmed = row.status === 'CONFIRMED', delivery = row.fulfillmentMethod === 'DELIVERY';
  const out = row.delivery?.status === 'OUT_FOR_DELIVERY';
  const canCollect = row.paymentMethod !== 'BANK_TRANSFER' && Number(row.invoice?.remainingAmount) > 0;
  return (
    <>
      <p><a href="/admin/orders">{t.onlineOrders}</a></p>
      <h1>{t[row.status]}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      <p>{row.customerName} <bdi dir="ltr">{row.customerPhone}</bdi></p>
      <OrderDetails order={row} />
      {row.invoice && <p><a href={`/admin/invoices/${row.invoice.id}`}><bdi dir="ltr">{row.invoice.invoiceNumber}</bdi></a>
        {' '}{t.remaining}: <Money value={row.invoice.remainingAmount} currency="YER" /></p>}
      {row.transfers.some((x) => x.status === 'PENDING') && <p><a href="/admin/payments">{t.verify}</a></p>}
      <div className="row">
        {row.status === 'PENDING_CONFIRMATION' && <button disabled={busy} onClick={() => post('confirm')}>{t.confirmOnline}</button>}
        {confirmed && delivery && !out && <button disabled={busy} onClick={() => post('dispatch')}>{t.dispatchOrder}</button>}
        {confirmed && (!delivery || out) && <>
          {canCollect && <label><input type="checkbox" checked={cash} onChange={(e) => setCash(e.target.checked)} /> {t.collectCash}</label>}
          <button disabled={busy} onClick={() => post('complete', { cashCollected: cash })}>{t.completeOrder}</button>
        </>}
      </div>
      {confirmed && out && <ReasonAction label={t.failedDelivery} busy={busy} onConfirm={(reason) => post('delivery-failed', { reason })} />}
      {(row.status === 'PENDING_CONFIRMATION' || (confirmed && !out && permissions.includes('invoices.cancel')))
        && <ReasonAction label={t.cancelOrder} busy={busy} onConfirm={(reason) => post('cancel', { reason })} />}
      {row.status === 'COMPLETED' && <p><a href={`/admin/sales/${id}`}>{t.saleOpen}</a></p>}
    </>
  );
}
