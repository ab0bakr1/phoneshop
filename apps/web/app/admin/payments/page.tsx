'use client';
import { useCallback, useEffect, useState } from 'react';
import { formatShopDateTime } from '@phoneshop/shared';
import { api } from '../../../lib/api';
import { Currency, fields, Money, ReasonAction } from '../../../lib/billing';
import { useSave } from '../../../lib/catalog';
import { Attachments } from '../../../lib/finance';
import { PayoutFields, payoutBody } from '../../../lib/returns';
import { usePermissions } from '../../../lib/purchases';
import { useUi } from '../../../lib/ui';

const STATUSES = ['PENDING', 'CONFIRMED', 'REJECTED', 'REVERSED'] as const;
interface Payment { id: string; method: 'CASH' | 'CASH_ON_DELIVERY' | 'BANK_TRANSFER'; status: (typeof STATUSES)[number];
  currencyCode: Currency; amount: string; paidAt: string; transactionReference: string | null; unallocatedAmount: string;
  invoices: { id: string; invoiceNumber: string }[] }
interface Open { id: string; invoiceNumber: string; paymentStatus: string | null }
interface Account { id: string; bankName: string; accountName: string; accountNumber: string; isActive: boolean }

export default function Payments() {
  const { t, locale } = useUi();
  const permissions = usePermissions();
  const can = (p: string) => permissions.includes(p);
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<Payment[] | null>(null);
  const [open, setOpen] = useState<Open[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const load = useCallback(async () => {
    setRows(await api<Payment[]>('GET', `/payments?page=${page}&status=${status}`));
    setOpen((await api<Open[]>('GET', '/invoices')).filter((i) => i.paymentStatus && i.paymentStatus !== 'PAID'));
    setAccounts(await api<Account[]>('GET', '/bank-accounts'));
  }, [page, status]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);

  return (
    <>
      <h1>{t.payments}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      <label>{t.status}<select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
        <option value="">{t.all}</option>{STATUSES.map((s) => <option key={s} value={s}>{t[s]}</option>)}
      </select></label>
      {!rows ? <p>{t.loading}</p> : rows.length === 0 ? <p>{t.noPayments}</p> : (
        <div className="scroll"><table>
          <thead><tr><th>{t.amount}</th><th>{t.method}</th><th>{t.invoice}</th><th>{t.status}</th><th>{t.when}</th><th /></tr></thead>
          <tbody>{rows.map((p) => (
            <tr key={p.id}>
              <td><Money value={p.amount} currency={p.currencyCode} />
                {Number(p.unallocatedAmount) > 0 && <div>{t.credit}: <bdi dir="ltr">{p.unallocatedAmount}</bdi></div>}</td>
              <td>{t[p.method]} <bdi dir="ltr">{p.transactionReference}</bdi></td>
              <td>{p.invoices.map((i) => <div key={i.id}><a href={`/admin/invoices/${i.id}`}><bdi dir="ltr">{i.invoiceNumber}</bdi></a></div>)}</td>
              <td>{t[p.status]}</td>
              <td>{formatShopDateTime(new Date(p.paidAt), locale)}</td>
              <td>
                {p.method === 'BANK_TRANSFER' && <Attachments owner="PAYMENT_PROOF" id={p.id} canUpload={can('payments.record_cash')} />}
                {p.status === 'PENDING' && can('payments.verify_transfer') && <>
                  <details><summary>{t.verify}</summary>
                    <form method="post" onSubmit={(e) => save('POST', `/payments/${p.id}/verify`, { keepExcessAsCredit: fields(e).keep === 'on' })}>
                      <label className="row"><input type="checkbox" name="keep" />{t.keepExcess}</label>
                      <button disabled={busy}>{t.verify}</button>
                    </form>
                  </details>
                  <ReasonAction label={t.reject} busy={busy} onConfirm={(reason) => save('POST', `/payments/${p.id}/reject`, { reason })} />
                </>}
                {Number(p.unallocatedAmount) > 0 && can('payments.verify_transfer') && (
                  <details><summary>{t.applyCredit}</summary>
                    <form method="post" onSubmit={(e) => { const f = fields(e);
                      save('POST', `/payments/${p.id}/allocations`, { allocations: [{ invoiceId: f.invoiceId, amount: f.amount }] }); }}>
                      <label>{t.invoice}<select name="invoiceId" required>
                        {open.map((i) => <option key={i.id} value={i.id}>{i.invoiceNumber}</option>)}</select></label>
                      <label>{t.amount}<input name="amount" inputMode="decimal" required /></label>
                      <button disabled={busy}>{t.applyCredit}</button>
                    </form>
                  </details>
                )}
                {Number(p.unallocatedAmount) > 0 && can('refunds.manage') && (
                  <details><summary>{t.refundCredit}</summary>
                    <form method="post" onSubmit={(e) => { const f = fields(e);
                      save('POST', `/payments/${p.id}/refunds`, { amount: f.amount, reason: f.reason, ...payoutBody(f) }); }}>
                      <label>{t.amount}<input name="amount" inputMode="decimal" required defaultValue={p.unallocatedAmount} /></label>
                      <label>{t.reason}<input name="reason" required minLength={3} maxLength={300} /></label>
                      <PayoutFields accounts={accounts} />
                      <button disabled={busy}>{t.payRefund}</button>
                    </form>
                  </details>
                )}
                {p.status === 'CONFIRMED' && can('finance.reverse') &&
                  <ReasonAction label={t.reversePayment} busy={busy} onConfirm={(reason) => save('POST', `/payments/${p.id}/reverse`, { reason })} />}
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <div className="row">
        <button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{t.prev}</button>
        <button className="quiet" disabled={(rows?.length ?? 0) < 50} onClick={() => setPage(page + 1)}>{t.more}</button>
      </div>

      {can('settings.manage') && <>
        <h2>{t.bankAccounts}</h2>
        {accounts.map((a) => (
          <div className="row" key={a.id}>
            <span>{a.bankName}، {a.accountName}، <bdi dir="ltr">{a.accountNumber}</bdi> ({a.isActive ? t.active : t.disabled})</span>
            <button className="quiet" disabled={busy} onClick={() => save('PATCH', `/bank-accounts/${a.id}`, { isActive: !a.isActive })}>
              {a.isActive ? t.disable : t.enable}</button>
          </div>
        ))}
        <form method="post" onSubmit={async (e) => { const form = e.currentTarget; if (await save('POST', '/bank-accounts', fields(e))) form.reset(); }}>
          <label>{t.bankName}<input name="bankName" required maxLength={100} /></label>
          <label>{t.accountName}<input name="accountName" required maxLength={100} /></label>
          <label>{t.accountNumber}<input name="accountNumber" required maxLength={100} /></label>
          <button disabled={busy}>{t.save}</button>
        </form>
      </>}
    </>
  );
}
