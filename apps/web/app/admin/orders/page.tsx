'use client';
import { useEffect, useState } from 'react';
import { formatShopDateTime } from '@phoneshop/shared';
import { api } from '../../../lib/api';
import { Money } from '../../../lib/billing';
import { errorText, useUi } from '../../../lib/ui';

type Status = 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED';
interface Row { id: string; status: Status; createdAt: string; totalAmount: string; fulfillmentMethod: 'PICKUP' | 'DELIVERY'; customerName: string; customerPhone: string }
const STATUSES: Status[] = ['PENDING_CONFIRMATION', 'CONFIRMED', 'COMPLETED', 'CANCELLED', 'EXPIRED'];

export default function Orders() {
  const { t, locale } = useUi();
  const [status, setStatus] = useState('PENDING_CONFIRMATION');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { setRows(null); api<Row[]>('GET', `/orders?status=${status}&page=${page}`).then(setRows).catch((e) => setError(errorText(e, t.failed))); }, [status, page, t]);
  return (
    <>
      <h1>{t.onlineOrders}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      <label>{t.status}<select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
        <option value="">{t.all}</option>{STATUSES.map((s) => <option key={s} value={s}>{t[s]}</option>)}</select></label>
      {!rows ? !error && <p>{t.loading}</p> : rows.length === 0 ? <p>{t.noOrders}</p> : <div className="scroll"><table><tbody>{rows.map((r) => (
        <tr key={r.id}><td><a href={`/admin/orders/${r.id}`}>{formatShopDateTime(new Date(r.createdAt), locale)}</a></td>
          <td>{r.customerName} <bdi dir="ltr">{r.customerPhone}</bdi></td><td>{t[r.fulfillmentMethod]}</td>
          <td><Money value={r.totalAmount} currency="YER" /></td><td>{t[r.status]}</td></tr>
      ))}</tbody></table></div>}
      <p><button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{t.prev}</button>{' '}
        <button className="quiet" disabled={(rows?.length ?? 0) < 50} onClick={() => setPage(page + 1)}>{t.more}</button></p>
    </>
  );
}
