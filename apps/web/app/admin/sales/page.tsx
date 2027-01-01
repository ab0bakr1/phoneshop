'use client';
import { useEffect, useState } from 'react';
import { api } from '../../../lib/api';
import { Currency, fields, Money } from '../../../lib/billing';
import { errorText, useUi } from '../../../lib/ui';

interface Row { id: string; createdAt: string; status: 'COMPLETED' | 'CANCELLED'; currencyCode: Currency; totalAmount: string; customerNameSnapshot: string | null }
interface Found { id: string; saleId: string | null; repairTicketId: string | null; ticketNumber: string | null; invoiceNumber: string | null; imei: string | null; serialNumber: string | null; endsAt: string; voidedAt: string | null }
const day = (v: string) => new Date(v).toLocaleDateString('en-CA', { timeZone: 'Asia/Aden' });

export default function SalesPage() {
  const { t } = useUi();
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [found, setFound] = useState<Found[] | null>(null);
  const [error, setError] = useState('');
  const fail = (e: unknown) => setError(errorText(e, t.failed));
  useEffect(() => { api<Row[]>('GET', `/sales?page=${page}`).then(setRows).catch(fail); }, [page]);

  return (
    <>
      <h1>{t.sales}</h1>
      <p><a href="/admin/sales/new">{t.saleNew}</a></p>
      {error && <p className="error" role="alert">{error}</p>}
      <form method="post" onSubmit={(e) => {
        const q = fields(e).q;
        setError('');
        api<Found[]>('GET', `/warranties?q=${encodeURIComponent(q.trim())}`).then(setFound).catch(fail);
      }}>
        <label>{t.saleWarrantyFind}<input name="q" required minLength={3} maxLength={40} dir="ltr" /></label>
        <button>{t.saleWarranty}</button>
      </form>
      {found && (found.length === 0 ? <p>{t.saleNone}</p> : <ul>{found.map((w) => (
        <li key={w.id}><a href={w.saleId ? `/admin/sales/${w.saleId}` : `/admin/repairs/${w.repairTicketId}`}><bdi dir="ltr">{[w.invoiceNumber, w.ticketNumber, w.imei ?? w.serialNumber].filter(Boolean).join(' · ')}</bdi></a>: {w.voidedAt ? t.saleVoid : `${t.saleUntil} ${day(w.endsAt)}`}</li>
      ))}</ul>)}
      {!rows ? <p>{t.loading}</p> : <div className="scroll"><table><tbody>{rows.map((r) => (
        <tr key={r.id}><td><a href={`/admin/sales/${r.id}`}><bdi dir="ltr">{day(r.createdAt)}</bdi></a></td><td>{r.customerNameSnapshot ?? '—'}</td>
          <td><Money value={r.totalAmount} currency={r.currencyCode} /></td><td>{t[r.status]}</td></tr>
      ))}</tbody></table></div>}
      <p><button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>‹</button> {page}{' '}
        <button className="quiet" disabled={(rows?.length ?? 0) < 50} onClick={() => setPage(page + 1)}>›</button></p>
    </>
  );
}
