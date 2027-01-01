'use client';
import { useCallback, useEffect, useState } from 'react';
import { formatShopDateTime } from '@phoneshop/shared';
import { api } from '../../../lib/api';
import { useSave } from '../../../lib/catalog';
import { OrderForm, usePermissions } from '../../../lib/purchases';
import { useUi } from '../../../lib/ui';

const STATUSES = ['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED', 'CANCELLED'] as const;
interface Row { id: string; supplier: string; supplierInvoiceNumber: string | null; status: (typeof STATUSES)[number];
  totalAmount: string; currencyCode: 'YER' | 'USD'; createdAt: string }

export default function Purchases() {
  const { t, locale } = useUi();
  const canManage = usePermissions().includes('purchases.manage');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<Row[] | null>(null);
  const load = useCallback(async () => setRows(await api<Row[]>('GET', `/purchases?page=${page}&status=${status}`)), [page, status]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  return (
    <>
      <h1>{t.purchases}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {canManage && <details><summary>{t.newPurchase}</summary><OrderForm busy={busy} onSave={(body) => save('POST', '/purchases', body)} /></details>}
      <label>{t.status}<select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
        <option value="">{t.all}</option>{STATUSES.map((s) => <option key={s} value={s}>{t[s]}</option>)}
      </select></label>
      {!rows ? <p>{t.loading}</p> : rows.length === 0 ? <p>{t.noPurchases}</p> : (
        <div className="scroll"><table>
          <thead><tr><th>{t.supplier}</th><th>{t.status}</th><th>{t.total}</th><th>{t.when}</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}>
              <td><a href={`/admin/purchases/${r.id}`}>{r.supplier}</a> <bdi dir="ltr">{r.supplierInvoiceNumber}</bdi></td>
              <td>{t[r.status]}</td>
              <td><bdi dir="ltr">{r.totalAmount}</bdi> {t[r.currencyCode]}</td>
              <td>{formatShopDateTime(new Date(r.createdAt), locale)}</td>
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
