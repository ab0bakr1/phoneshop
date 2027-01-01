'use client';
import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { api } from '../../../../lib/api';
import { Currency, fields, Money } from '../../../../lib/billing';
import { useSave } from '../../../../lib/catalog';
import { usePermissions } from '../../../../lib/purchases';
import { useUi } from '../../../../lib/ui';

interface Sale { channel: string; status: 'COMPLETED' | 'CANCELLED'; currencyCode: Currency; totalAmount: string; cancellationReason: string | null;
  invoices: { id: string; invoiceNumber: string }[];
  returns: { id: string; status: 'REQUESTED' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED' }[];
  items: { id: string; description: string; quantity: string; lineTotal: string; returnableQuantity: string;
    warranty: { endsAt: string; terms: string; exclusions: string; voidedAt: string | null } | null }[] }

export default function SalePage() {
  const { t } = useUi();
  const { id } = useParams<{ id: string }>();
  const permissions = usePermissions();
  const [sale, setSale] = useState<Sale | null>(null);
  const load = useCallback(async () => setSale(await api<Sale>('GET', `/sales/${id}`)), [id]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  if (!sale) return error ? <p className="error" role="alert">{error}</p> : <p>{t.loading}</p>;

  return (
    <>
      <h1>{t.sales}: {t[sale.status]}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {sale.cancellationReason && <p>{sale.cancellationReason}</p>}
      {sale.invoices.map((i) => <p key={i.id}><a href={`/admin/invoices/${i.id}`}><bdi dir="ltr">{i.invoiceNumber}</bdi></a></p>)}
      <p>{t.total}: <Money value={sale.totalAmount} currency={sale.currencyCode} /></p>
      <ul>{sale.items.map((i) => (
        <li key={i.id}>{i.description} × <bdi dir="ltr">{i.quantity}</bdi> = <bdi dir="ltr">{i.lineTotal}</bdi>
          {i.warranty && <p>{t.saleWarranty}: {i.warranty.voidedAt ? t.saleVoid
            : `${t.saleUntil} ${new Date(i.warranty.endsAt).toLocaleDateString('en-CA', { timeZone: 'Asia/Aden' })}`}
            <br />{i.warranty.terms}<br />{i.warranty.exclusions}</p>}
        </li>
      ))}</ul>
      {sale.returns.map((r) => <p key={r.id}><a href={`/admin/returns/${r.id}`}>{t.returnOne}: {t[r.status]}</a></p>)}
      {sale.status === 'COMPLETED' && permissions.includes('returns.create') && sale.items.some((i) => Number(i.returnableQuantity) > 0) && (
        <details><summary>{t.returnRequest}</summary>
          <form method="post" onSubmit={async (e) => {
            const form = e.currentTarget, f = fields(e);
            const items = sale.items.map((i) => ({ saleItemId: i.id, quantity: Number(f[i.id] ?? 0) })).filter((i) => i.quantity > 0);
            if (await save('POST', '/returns', { saleId: id, reason: f.reason, items })) form.reset();
          }}>
            {sale.items.filter((i) => Number(i.returnableQuantity) > 0).map((i) => (
              <label key={i.id}>{i.description} ({t.returnableQty}: {i.returnableQuantity})
                <input name={i.id} type="number" dir="ltr" min={0} max={Number(i.returnableQuantity)} defaultValue={0} /></label>
            ))}
            <label>{t.reason}<input name="reason" required minLength={3} maxLength={300} /></label>
            <button disabled={busy}>{t.returnRequest}</button>
          </form>
        </details>
      )}
      {sale.status === 'COMPLETED' && sale.channel === 'STORE' && permissions.includes('invoices.cancel')
        && !sale.returns.some((r) => r.status === 'REQUESTED' || r.status === 'ACCEPTED') && (
        <details><summary>{t.saleCancel}</summary>
          <form method="post" onSubmit={(e) => { void save('POST', `/sales/${id}/cancel`, { reason: fields(e).reason, goodsReturned: true }); }}>
            <label>{t.reason}<input name="reason" required minLength={3} maxLength={300} /></label>
            <label><input type="checkbox" required /> {t.saleGoods}</label>
            <button disabled={busy}>{t.saleCancel}</button>
          </form>
        </details>
      )}
    </>
  );
}
