'use client';
import { useCallback, useEffect, useState } from 'react';
import { formatShopDateTime } from '@phoneshop/shared';
import { api } from '../../../lib/api';
import { Currency, Money } from '../../../lib/billing';
import { useSave } from '../../../lib/catalog';
import { useUi } from '../../../lib/ui';

interface Row { id: string; invoiceNumber: string; status: 'ISSUED' | 'CANCELLED'; issuedAt: string; currencyCode: Currency;
  totalAmount: string; remainingAmount: string; paymentStatus: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID' | null }

export default function Invoices() {
  const { t, locale } = useUi();
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<Row[] | null>(null);
  const load = useCallback(async () => setRows(await api<Row[]>('GET', `/invoices?page=${page}`)), [page]);
  const { fail, error } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  return (
    <>
      <h1>{t.invoices}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {!rows ? <p>{t.loading}</p> : rows.length === 0 ? <p>{t.noInvoices}</p> : (
        <div className="scroll"><table>
          <thead><tr><th>{t.invoice}</th><th>{t.status}</th><th>{t.total}</th><th>{t.remaining}</th><th>{t.when}</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}>
              <td><a href={`/admin/invoices/${r.id}`}><bdi dir="ltr">{r.invoiceNumber}</bdi></a></td>
              <td>{t[r.paymentStatus ?? 'CANCELLED']}</td>
              <td><Money value={r.totalAmount} currency={r.currencyCode} /></td>
              <td><Money value={r.remainingAmount} currency={r.currencyCode} /></td>
              <td>{formatShopDateTime(new Date(r.issuedAt), locale)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <div className="row">
        <button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{t.prev}</button>
        <button className="quiet" disabled={(rows?.length ?? 0) < 50} onClick={() => setPage(page + 1)}>{t.more}</button>
      </div>
    </>
  );
}
