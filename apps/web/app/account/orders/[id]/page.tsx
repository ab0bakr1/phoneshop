'use client';
import { useState } from 'react';
import { useParams } from 'next/navigation';
import { formatShopDateTime } from '@phoneshop/shared';
import { api } from '../../../../lib/api';
import { fields } from '../../../../lib/billing';
import { paymentState } from '../../../../lib/cart';
import { useSave } from '../../../../lib/catalog';
import { orderSteps } from '../../../../lib/progress';
import { Badge, OrderDetails, OrderView, Price, Steps, useLoad, useShop } from '../../../../lib/shop';
import { errorText } from '../../../../lib/ui';

interface Bank { id: string; bankName: string; accountName: string; accountNumber: string }

export default function MyOrder() {
  const { s, t, locale } = useShop();
  const { id } = useParams<{ id: string }>();
  const order = useLoad<OrderView>(`/shop/me/orders/${id}`);
  const banks = useLoad<Bank[]>('/shop/me/bank-accounts');
  const { save, error, busy } = useSave(order.reload);
  const [fileError, setFileError] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const o = order.data;
  if (!o) return <p className={order.error ? 'error' : ''}>{order.error || t.loading}</p>;
  const pending = o.transfers.find((x) => x.status === 'PENDING');
  const canTransfer = o.status === 'CONFIRMED' && o.paymentMethod === 'BANK_TRANSFER' && !pending && Number(o.invoice?.remainingAmount) > 0;
  const upload = (paymentId: string, file: File) => {
    const body = new FormData(); body.set('file', file);
    api('POST', `/shop/me/orders/${id}/transfers/${paymentId}/proof`, body, { 'idempotency-key': crypto.randomUUID() })
      .then(order.reload).catch((e) => setFileError(errorText(e, t.failed)));
  };
  const payment = paymentState(o.invoice);
  return (
    <>
      <p><a href="/account">{s.account}</a></p>
      <h1>{s.order} <bdi>{formatShopDateTime(new Date(o.createdAt), locale)}</bdi></h1>
      <p className="row"><Badge status={o.status} />{payment && <>{s.paymentStatus} <Badge status={payment} /></>}</p>
      <Steps steps={orderSteps(o.status)} />
      {(error || fileError) && <p className="error" role="alert">{error || fileError}</p>}
      {o.expiresAt && <p>{s.expires} {formatShopDateTime(new Date(o.expiresAt), locale)}</p>}
      <OrderDetails order={o} />
      {payment && <dl className="totals"><dt>{s.paid}</dt><dd><Price value={o.invoice!.paidAmount} /></dd>
        <dt>{s.remaining}</dt><dd><Price value={o.invoice!.remainingAmount} /></dd></dl>}
      {o.status === 'PENDING_CONFIRMATION' && (cancelling ? <p className="row">
        <button className="danger" disabled={busy} onClick={() => save('POST', `/shop/me/orders/${id}/cancel`, {})}>{s.confirmCancel}</button>
        <button className="quiet" onClick={() => setCancelling(false)}>{s.keep}</button>
      </p> : <p><button className="quiet" onClick={() => setCancelling(true)}>{s.cancelOrder}</button></p>)}
      {canTransfer && (
        <form method="post" onSubmit={(e) => {
          const f = fields(e);
          // The field is typed in Aden time (UTC+3, no daylight saving).
          void save('POST', `/shop/me/orders/${id}/transfers`, { ...f, transferredAt: `${f.transferredAt}:00+03:00` });
        }}>
          <p>{s.review}</p>
          <fieldset className="options">
            <legend>{s.bank}</legend>
            {banks.data?.map((b, n) => <label key={b.id}><input type="radio" name="bankAccountId" value={b.id} required defaultChecked={n === 0} />
              <span>{b.bankName}، {b.accountName}<br /><bdi dir="ltr" className="account-number">{b.accountNumber}</bdi></span></label>)}
          </fieldset>
          <label>{s.amount}<input name="amount" inputMode="decimal" dir="ltr" required defaultValue={o.invoice?.remainingAmount} /></label>
          <label>{t.currency}<select name="currencyCode"><option value="YER">{t.YER}</option><option value="USD">{t.USD}</option></select></label>
          <label>{s.reference}<input name="transactionReference" dir="ltr" required maxLength={64} /></label>
          <label>{s.when}<input name="transferredAt" type="datetime-local" required /></label>
          <button disabled={busy}>{s.transfer}</button>
        </form>
      )}
      {pending && !pending.hasProof && <label>{s.proof}<input type="file" accept="image/jpeg,image/png,image/webp,application/pdf"
        onChange={(e) => { const file = e.target.files?.[0]; if (file) upload(pending.id, file); }} /></label>}
      {pending && <p>{s.review}</p>}
    </>
  );
}
