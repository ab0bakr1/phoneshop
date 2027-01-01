'use client';
import { useCallback, useEffect, useState } from 'react';
import { formatShopDateTime } from '@phoneshop/shared';
import { api } from '../../../lib/api';
import { Currency, fields, Money } from '../../../lib/billing';
import { useSave } from '../../../lib/catalog';
import { usePermissions } from '../../../lib/purchases';
import { PayoutAccount, payoutBody, PayoutFields } from '../../../lib/returns';
import { useUi } from '../../../lib/ui';

const STATUSES = ['REQUESTED', 'ACCEPTED', 'REJECTED', 'CANCELLED'] as const;
interface Return { id: string; status: (typeof STATUSES)[number]; reason: string; createdAt: string; currencyCode: Currency; totalAmount: string | null }
interface Refund { id: string; salesReturnId: string | null; amount: string; currencyCode: Currency; reason: string }

export default function Returns() {
  const { t, locale } = useUi();
  const canPay = usePermissions().includes('refunds.manage');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<Return[] | null>(null);
  const [refunds, setRefunds] = useState<Refund[]>([]);
  const [accounts, setAccounts] = useState<PayoutAccount[]>([]);
  const load = useCallback(async () => {
    setRows(await api<Return[]>('GET', `/returns?page=${page}&status=${status}`));
    if (canPay) {
      setRefunds(await api<Refund[]>('GET', '/refunds?status=PENDING'));
      setAccounts(await api<PayoutAccount[]>('GET', '/bank-accounts'));
    }
  }, [page, status, canPay]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);

  return (
    <>
      <h1>{t.returns}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {canPay && <>
        <h2>{t.pendingRefunds}</h2>
        {refunds.length === 0 ? <p>{t.noRefunds}</p> : refunds.map((r) => (
          <div key={r.id}>
            <p><Money value={r.amount} currency={r.currencyCode} />، {r.reason}</p>
            {r.salesReturnId ? <p><a href={`/admin/returns/${r.salesReturnId}`}>{t.payRefund}</a></p> : (
              // Credit refunds reopened by a reversal have no return page.
              <form method="post" onSubmit={(e) => save('POST', `/refunds/${r.id}/execute`, payoutBody(fields(e)))}>
                <PayoutFields accounts={accounts} />
                <button disabled={busy}>{t.payRefund}</button>
              </form>
            )}
          </div>
        ))}
      </>}
      <label>{t.status}<select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
        <option value="">{t.all}</option>{STATUSES.map((s) => <option key={s} value={s}>{t[s]}</option>)}
      </select></label>
      {!rows ? <p>{t.loading}</p> : rows.length === 0 ? <p>{t.noReturns}</p> : (
        <div className="scroll"><table>
          <thead><tr><th>{t.when}</th><th>{t.reason}</th><th>{t.status}</th><th>{t.returnedValue}</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}>
              <td><a href={`/admin/returns/${r.id}`}>{formatShopDateTime(new Date(r.createdAt), locale)}</a></td>
              <td>{r.reason}</td><td>{t[r.status]}</td>
              <td>{r.totalAmount !== null && <Money value={r.totalAmount} currency={r.currencyCode} />}</td>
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
