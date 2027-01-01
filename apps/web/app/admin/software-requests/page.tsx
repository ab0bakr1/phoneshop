'use client';
import { useCallback, useEffect, useState } from 'react';
import { formatShopDateTime, SOFTWARE_STATUSES, SoftwareStatus } from '@phoneshop/shared';
import { api } from '../../../lib/api';
import { fields } from '../../../lib/billing';
import { formBody, useSave } from '../../../lib/catalog';
import { usePermissions } from '../../../lib/purchases';
import { useUi } from '../../../lib/ui';

interface Request { id: string; requestNumber: string; status: SoftwareStatus; deviceBrand: string; deviceModel: string; customerNameSnapshot: string; createdAt: string }
interface Customer { id: string; fullName: string; phoneNormalized: string }

export default function SoftwareRequests() {
  const { t, locale } = useUi();
  const canIntake = usePermissions().includes('repairs.intake');
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<Request[] | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const load = useCallback(async () => setRows(await api<Request[]>('GET', `/software-requests?page=${page}&status=${status}&q=${encodeURIComponent(q)}`)), [page, status, q]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);

  return (
    <>
      <h1>{t.softwareRequests}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {canIntake && <details><summary>{t.softwareNew}</summary>
        <form method="post" onSubmit={(e) => { const { q: term } = fields(e);
          api<Customer[]>('GET', `/customers?q=${encodeURIComponent(term)}`).then(setCustomers).catch(fail); }}>
          <label>{t.search}<input name="q" required /></label>
          <button className="quiet">{t.choose}</button>
        </form>
        <form method="post" onSubmit={async (e) => { const body = formBody(e), form = e.currentTarget;
          if (await save('POST', '/software-requests', body)) { form.reset(); setCustomers([]); } }}>
          <label>{t.customer}<select name="customerId" required>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName} {c.phoneNormalized}</option>)}
          </select></label>
          <label>{t.deviceBrand}<input name="deviceBrand" required maxLength={60} /></label>
          <label>{t.deviceModel}<input name="deviceModel" required maxLength={60} /></label>
          <label>{t.imeiOpt}<input name="imei" maxLength={32} dir="ltr" /></label>
          <label>{t.problem}<input name="problemDescription" required maxLength={1000} /></label>
          <label>{t.intakeCondition}<input name="conditionOnIntake" required maxLength={1000} /></label>
          <label>{t.accessories}<input name="accessoriesReceived" required maxLength={500} /></label>
          <button disabled={busy}>{t.softwareNew}</button>
        </form>
      </details>}
      <label>{t.repairFind}<input value={q} dir="ltr" onChange={(e) => { setQ(e.target.value.trim()); setPage(1); }} /></label>
      <label>{t.status}<select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
        <option value="">{t.all}</option>{SOFTWARE_STATUSES.map((s) => <option key={s} value={s}>{(s === 'UNREPAIRABLE' ? t.sw_UNREPAIRABLE : t[`rs_${s}`])}</option>)}
      </select></label>
      {!rows ? <p>{t.loading}</p> : rows.length === 0 ? <p>{t.softwareNone}</p> : (
        <div className="scroll"><table>
          <thead><tr><th>{t.code}</th><th>{t.customer}</th><th>{t.deviceModel}</th><th>{t.status}</th><th>{t.when}</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}><td><a href={`/admin/software-requests/${r.id}`}><bdi dir="ltr">{r.requestNumber}</bdi></a></td><td>{r.customerNameSnapshot}</td>
              <td><bdi>{r.deviceBrand} {r.deviceModel}</bdi></td><td>{(r.status === 'UNREPAIRABLE' ? t.sw_UNREPAIRABLE : t[`rs_${r.status}`])}</td><td>{formatShopDateTime(new Date(r.createdAt), locale)}</td></tr>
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
