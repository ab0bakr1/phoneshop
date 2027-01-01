'use client';
import { useCallback, useEffect, useState } from 'react';
import { SELLER_ID_TYPES } from '@phoneshop/shared';
import { api } from '../../../lib/api';
import { fields } from '../../../lib/billing';
import { useSave } from '../../../lib/catalog';
import { useUi } from '../../../lib/ui';

interface Row { id: string; status: string; customer: string; device: string }
interface Customer { id: string; fullName: string; phoneNormalized: string }

export default function Buyback() {
  const { t } = useUi();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [page, setPage] = useState(1);
  const load = useCallback(async () => setRows(await api<Row[]>('GET', `/buyback?page=${page}`)), [page]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);

  return (
    <>
      <h1>{t.buyback}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      <details><summary>{t.bbNew}</summary>
        <form onSubmit={(e) => { const { q } = fields(e);
          api<Customer[]>('GET', `/customers?q=${encodeURIComponent(q)}`).then(setCustomers).catch(fail); }}>
          <label>{t.search}<input name="q" required /></label><button className="quiet">{t.choose}</button>
        </form>
        <form method="post" onSubmit={(e) => { const f = fields(e);
          save('POST', '/buyback', { customerId: f.customerId, deviceDescription: f.device, sellerIdType: f.idType,
            sellerIdNumber: f.idNumber, ownershipDeclared: true }); }}>
          <label>{t.customer}<select name="customerId" required>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName} {c.phoneNormalized}</option>)}</select></label>
          <label>{t.bbDevice}<input name="device" required maxLength={300} /></label>
          <label>{t.bbIdType}<select name="idType">
            {SELLER_ID_TYPES.map((x) => <option key={x} value={x}>{x === 'OTHER' ? t.OTHER_ID : t[x]}</option>)}</select></label>
          <label>{t.bbIdNumber}<input name="idNumber" required maxLength={40} dir="ltr" /></label>
          <label><input type="checkbox" required /> {t.bbDeclare}</label>
          <button disabled={busy}>{t.save}</button>
        </form>
      </details>
      {!rows ? <p>{t.loading}</p> : rows.length === 0 ? <p>{t.bbNone}</p> : (
        <div className="scroll"><table>
          <thead><tr><th>{t.customer}</th><th>{t.bbDevice}</th><th>{t.status}</th><th /></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.id}><td>{r.customer}</td><td>{r.device}</td>
            <td>{t[`bs_${r.status}` as 'bs_OPEN']}</td><td><a href={`/admin/buyback/${r.id}`}>{t.bbOpen}</a></td></tr>)}</tbody>
        </table></div>
      )}
      <div className="row">
        <button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{t.prev}</button>
        <button className="quiet" disabled={(rows?.length ?? 0) < 50} onClick={() => setPage(page + 1)}>{t.more}</button>
      </div>
    </>
  );
}
