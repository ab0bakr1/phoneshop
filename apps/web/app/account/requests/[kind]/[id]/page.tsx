'use client';
import { useState } from 'react';
import { useParams } from 'next/navigation';
import { formatShopDateTime } from '@phoneshop/shared';
import { Currency } from '../../../../../lib/billing';
import { useSave } from '../../../../../lib/catalog';
import { groupDigits } from '../../../../../lib/cart';
import { requestSteps } from '../../../../../lib/progress';
import { Badge, Price, ShopKey, Steps, useLoad, useShop } from '../../../../../lib/shop';

interface View {
  number: string; status: ShopKey; device: string; problemDescription: string;
  estimate: { id: string; status: ShopKey; currencyCode: Currency; totalAmount: string; validUntil: string; expired: boolean;
    items: { description: string; quantity: number; unitPrice: string; discountAmount: string }[] } | null;
  invoice: { invoiceNumber: string; currencyCode: Currency; totalAmount: string; paidAmount: string } | null;
}

export default function MyRequest() {
  const { s, t, locale } = useShop();
  const { kind, id } = useParams<{ kind: 'repair' | 'software'; id: string }>();
  const { data: r, error: loadError, reload } = useLoad<View>(`/shop/me/requests/${kind}/${id}`);
  const { save, error, busy } = useSave(reload);
  const [declining, setDeclining] = useState(false);
  if (!r) return <p className={loadError ? 'error' : ''}>{loadError || t.loading}</p>;
  const post = (action: string, body: object = {}) => save('POST', `/shop/me/requests/${kind}/${id}/${action}`, body);
  const e = r.estimate;
  return (
    <>
      <p><a href="/account">{s.account}</a></p>
      <h1><bdi dir="ltr">{r.number}</bdi></h1>
      <p><Badge status={r.status} /></p>
      <Steps steps={requestSteps(kind, r.status)} />
      {error && <p className="error" role="alert">{error}</p>}
      <p><bdi>{r.device}</bdi>: {r.problemDescription}</p>
      {e && <>
        <h2>{s.quote} <Badge status={e.status} /></h2>
        <div className="scroll"><table><tbody>{e.items.map((i, n) => <tr key={n}><td>{i.description}</td><td><bdi dir="ltr">{i.quantity} × {groupDigits(i.unitPrice)}
          {Number(i.discountAmount) > 0 && ` − ${groupDigits(i.discountAmount)}`}</bdi></td></tr>)}</tbody></table></div>
        <p>{s.total}: <Price value={e.totalAmount} currency={e.currencyCode} /> ({s.tax} +) · {s.validUntil} {formatShopDateTime(new Date(e.validUntil), locale)}</p>
        {r.status === 'AWAITING_APPROVAL' && e.status === 'PENDING' && !e.expired && <div className="row">
          <button disabled={busy} onClick={() => post('approve', { estimateId: e.id, channel: 'WEBSITE' })}>{s.approve}</button>
          {declining ? <>
            <button className="danger" disabled={busy} onClick={() => post('decline', { estimateId: e.id })}>{s.confirmDecline}</button>
            <button className="quiet" onClick={() => setDeclining(false)}>{s.keep}</button>
          </> : <button className="quiet" onClick={() => setDeclining(true)}>{s.decline}</button>}
        </div>}
      </>}
      {r.invoice && <p>{s.invoice} <bdi dir="ltr">{r.invoice.invoiceNumber}</bdi>: <Price value={r.invoice.totalAmount} currency={r.invoice.currencyCode} />,
        {' '}{s.paid} <Price value={r.invoice.paidAmount} currency={r.invoice.currencyCode} /></p>}
      {r.status === 'REQUESTED' && <button className="quiet" disabled={busy} onClick={() => post('cancel')}>{s.cancelRequest}</button>}
    </>
  );
}
