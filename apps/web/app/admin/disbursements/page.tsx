'use client';
import { useCallback, useEffect, useState } from 'react';
import { formatShopDateTime } from '@phoneshop/shared';
import { api } from '../../../lib/api';
import { Currency, fields, Money, ReasonAction } from '../../../lib/billing';
import { useSave } from '../../../lib/catalog';
import { Attachments } from '../../../lib/finance';
import { usePermissions } from '../../../lib/purchases';
import { useUi } from '../../../lib/ui';

interface Row { id: string; method: 'CASH' | 'BANK_TRANSFER'; status: 'CONFIRMED' | 'REVERSED'; purpose: 'PURCHASE' | 'EXPENSE' | 'REFUND' | 'BUYBACK';
  amount: string; currencyCode: Currency; paidAt: string; transactionReference: string | null; supplierId: string | null;
  supplier: string | null; unallocatedAmount: string }
interface Payable { id: string; customer: string; device: string; currencyCode: Currency; remaining: string }
interface Order { id: string; supplierId: string; supplierInvoiceNumber: string | null; status: string; totalAmount: string; currencyCode: Currency }

export default function Disbursements() {
  const { t, locale } = useUi();
  const canReverse = usePermissions().includes('finance.reverse');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [payables, setPayables] = useState<Payable[]>([]);
  const load = useCallback(async () => {
    setRows(await api<Row[]>('GET', `/disbursements?page=${page}`));
    setOrders((await api<Order[]>('GET', '/purchases')).filter((o) => !['DRAFT', 'CANCELLED'].includes(o.status)));
    setPayables(await api<Payable[]>('GET', '/buyback/payables'));
  }, [page]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);

  return (
    <>
      <h1>{t.disbursements}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {!rows ? <p>{t.loading}</p> : rows.length === 0 ? <p>{t.noDisbursements}</p> : (
        <div className="scroll"><table>
          <thead><tr><th>{t.amount}</th><th>{t.method}</th><th>{t.paidFor}</th><th>{t.status}</th><th>{t.when}</th><th /></tr></thead>
          <tbody>{rows.map((d) => (
            <tr key={d.id}>
              <td><Money value={d.amount} currency={d.currencyCode} />
                {Number(d.unallocatedAmount) > 0 && <div>{t.credit}: <bdi dir="ltr">{d.unallocatedAmount}</bdi></div>}</td>
              <td>{t[d.method]} <bdi dir="ltr">{d.transactionReference}</bdi></td>
              <td>{d.purpose === 'PURCHASE' ? d.supplier : d.purpose === 'REFUND' ? t.REFUND : d.purpose === 'BUYBACK' ? t.BUYBACK : t.expenses}</td>
              <td>{t[d.status]}</td>
              <td>{formatShopDateTime(new Date(d.paidAt), locale)}</td>
              <td>
                <Attachments owner="DISBURSEMENT" id={d.id} canUpload />
                {d.purpose === 'PURCHASE' && Number(d.unallocatedAmount) > 0 && <details><summary>{t.applyCredit}</summary>
                  <form method="post" onSubmit={(e) => { const f = fields(e);
                    save('POST', `/disbursements/${d.id}/allocations`, { allocations: [{ documentId: f.orderId, amount: f.amount }] }); }}>
                    <label>{t.purchases}<select name="orderId" required>
                      {orders.filter((o) => o.supplierId === d.supplierId).map((o) => <option key={o.id} value={o.id}>
                        {o.supplierInvoiceNumber ?? o.id.slice(0, 8)} ({o.totalAmount} {t[o.currencyCode]})</option>)}</select></label>
                    <label>{t.amount}<input name="amount" inputMode="decimal" dir="ltr" required /></label>
                    <button disabled={busy}>{t.applyCredit}</button>
                  </form>
                </details>}
                {d.status === 'CONFIRMED' && canReverse && <ReasonAction label={t.reverseDisbursement} busy={busy}
                  onConfirm={(reason) => save('POST', `/disbursements/${d.id}/reverse`, { reason })} />}
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {payables.length > 0 && <details><summary>{t.bbPay}</summary>
        {/* Cash in the order currency; transfers follow the same API with `transfer`. */}
        {payables.map((p) => <form key={p.id} method="post" onSubmit={(e) => { const { amount } = fields(e);
          save('POST', '/disbursements', { method: 'CASH', currencyCode: p.currencyCode, amount, purpose: 'BUYBACK',
            allocations: [{ documentId: p.id, amount }] }); }}>
          <span>{p.customer}: {p.device} (<Money value={p.remaining} currency={p.currencyCode} />)</span>
          <label>{t.amount}<input name="amount" inputMode="decimal" dir="ltr" required /></label>
          <button disabled={busy}>{t.save}</button>
        </form>)}
      </details>}
      <div className="row">
        <button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{t.prev}</button>
        <button className="quiet" disabled={(rows?.length ?? 0) < 50} onClick={() => setPage(page + 1)}>{t.more}</button>
      </div>
    </>
  );
}
