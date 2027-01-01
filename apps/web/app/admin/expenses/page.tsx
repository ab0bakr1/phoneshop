'use client';
import { useCallback, useEffect, useState } from 'react';
import { EXPENSE_CATEGORIES, formatShopDateTime } from '@phoneshop/shared';
import { api } from '../../../lib/api';
import { Currency, fields, Money, ReasonAction } from '../../../lib/billing';
import { useSave } from '../../../lib/catalog';
import { Attachments, usePayFields } from '../../../lib/finance';
import { useUi } from '../../../lib/ui';

interface Expense { id: string; category: (typeof EXPENSE_CATEGORIES)[number]; description: string; amount: string; currencyCode: Currency;
  incurredAt: string; status: 'RECORDED' | 'CANCELLED'; remainingAmount: string; paymentStatus: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID' | null }

export default function Expenses() {
  const { t, locale } = useUi();
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<Expense[] | null>(null);
  const load = useCallback(async () => setRows(await api<Expense[]>('GET', `/expenses?page=${page}`)), [page]);
  const { save, fail, error, busy } = useSave(load);
  const pay = usePayFields();
  useEffect(() => { load().catch(fail); }, [load, fail]);

  return (
    <>
      <h1>{t.expenses}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      <details><summary>{t.addExpense}</summary>
        <form method="post" onSubmit={async (e) => {
          const form = e.currentTarget; const { date, ...body } = fields(e);
          if (await save('POST', '/expenses', { ...body, incurredAt: `${date}:00+03:00` })) form.reset();
        }}>
          <label>{t.category}<select name="category">{EXPENSE_CATEGORIES.map((c) => <option key={c} value={c}>{t[c]}</option>)}</select></label>
          <label>{t.details}<input name="description" required minLength={3} maxLength={300} /></label>
          <label>{t.amount}<input name="amount" inputMode="decimal" dir="ltr" required /></label>
          <label>{t.currency}<select name="currencyCode"><option value="YER">{t.YER}</option><option value="USD">{t.USD}</option></select></label>
          <label>{t.expenseTime}<input name="date" type="datetime-local" required /></label>
          <button disabled={busy}>{t.save}</button>
        </form>
      </details>
      {!rows ? <p>{t.loading}</p> : rows.length === 0 ? <p>{t.noExpenses}</p> : (
        <div className="scroll"><table>
          <thead><tr><th>{t.details}</th><th>{t.amount}</th><th>{t.remaining}</th><th>{t.status}</th><th /></tr></thead>
          <tbody>{rows.map((x) => (
            <tr key={x.id}>
              <td>{t[x.category]}: {x.description}<div>{formatShopDateTime(new Date(x.incurredAt), locale)}</div></td>
              <td><Money value={x.amount} currency={x.currencyCode} /></td>
              <td><bdi dir="ltr">{x.remainingAmount}</bdi></td>
              <td>{t[x.paymentStatus ?? 'CANCELLED']}</td>
              <td>
                {x.status === 'RECORDED' && x.paymentStatus !== 'PAID' && <details><summary>{t.pay}</summary>
                  <form method="post" onSubmit={async (e) => {
                    const form = e.currentTarget;
                    if (await save('POST', '/disbursements', pay.body('EXPENSE', x.id, fields(e)))) form.reset();
                  }}>{pay.inputs}<button disabled={busy}>{t.pay}</button></form>
                </details>}
                <Attachments owner="EXPENSE" id={x.id} canUpload />
                {x.status === 'RECORDED' && <ReasonAction label={t.cancelExpense} busy={busy}
                  onConfirm={(reason) => save('POST', `/expenses/${x.id}/cancel`, { reason })} />}
              </td>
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
