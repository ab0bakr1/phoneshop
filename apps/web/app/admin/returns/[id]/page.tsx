'use client';
import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { api } from '../../../../lib/api';
import { Currency, fields, Money, ReasonAction } from '../../../../lib/billing';
import { useSave } from '../../../../lib/catalog';
import { usePermissions } from '../../../../lib/purchases';
import { PayoutAccount, payoutBody, PayoutFields } from '../../../../lib/returns';
import { useUi } from '../../../../lib/ui';

interface Return { status: 'REQUESTED' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED'; saleId: string; invoiceId: string; invoiceNumber: string;
  reason: string; closeReason: string | null; currencyCode: Currency; totalAmount: string | null;
  items: { id: string; description: string; quantity: string; amount: string | null; itemCondition: string | null;
    restockDecision: 'RESTOCK' | 'DAMAGED' | null }[];
  refunds: { id: string; status: 'PENDING' | 'EXECUTED' | 'REVERSED'; amount: string; currencyCode: Currency }[] }

export default function ReturnPage() {
  const { t } = useUi();
  const { id } = useParams<{ id: string }>();
  const permissions = usePermissions();
  const can = (p: string) => permissions.includes(p);
  const canPay = can('refunds.manage');
  const [row, setRow] = useState<Return | null>(null);
  const [accounts, setAccounts] = useState<PayoutAccount[]>([]);
  const load = useCallback(async () => {
    setRow(await api<Return>('GET', `/returns/${id}`));
    if (canPay) setAccounts(await api<PayoutAccount[]>('GET', '/bank-accounts'));
  }, [id, canPay]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  if (!row) return error ? <p className="error" role="alert">{error}</p> : <p>{t.loading}</p>;

  return (
    <>
      <h1>{t.returnOne}: {t[row.status]}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      <p>{row.reason}{row.closeReason && `: ${row.closeReason}`}</p>
      <p>{can('invoices.view') ? <a href={`/admin/invoices/${row.invoiceId}`}><bdi dir="ltr">{row.invoiceNumber}</bdi></a>
        : <bdi dir="ltr">{row.invoiceNumber}</bdi>}</p>
      {row.totalAmount !== null && <div className="rate">{t.returnedValue}<strong><Money value={row.totalAmount} currency={row.currencyCode} /></strong></div>}
      <div className="scroll"><table>
        <thead><tr><th>{t.item}</th><th>{t.quantity}</th><th>{t.itemCondition}</th><th>{t.restockDecision}</th><th>{t.total}</th></tr></thead>
        <tbody>{row.items.map((i) => (
          <tr key={i.id}><td>{i.description}</td><td><bdi dir="ltr">{i.quantity}</bdi></td><td>{i.itemCondition}</td>
            <td>{i.restockDecision && t[i.restockDecision]}</td><td><bdi dir="ltr">{i.amount}</bdi></td></tr>
        ))}</tbody>
      </table></div>

      {row.status === 'REQUESTED' && can('returns.inspect') && (
        <form method="post" onSubmit={(e) => { const f = fields(e);
          save('POST', `/returns/${id}/accept`, { items: row.items.map((i) => (
            { id: i.id, itemCondition: f[`condition-${i.id}`], restockDecision: f[`decision-${i.id}`] })) }); }}>
          <h2>{t.inspect}</h2>
          {row.items.map((i) => (
            <fieldset key={i.id}><legend>{i.description}</legend>
              <label>{t.itemCondition}<input name={`condition-${i.id}`} required maxLength={300} /></label>
              <label>{t.restockDecision}<select name={`decision-${i.id}`} required defaultValue="">
                <option value="" disabled>{t.choose}</option>
                <option value="RESTOCK">{t.RESTOCK}</option><option value="DAMAGED">{t.DAMAGED}</option></select></label>
            </fieldset>
          ))}
          <button disabled={busy}>{t.acceptReturn}</button>
        </form>
      )}
      {row.status === 'REQUESTED' && can('returns.inspect') &&
        <ReasonAction label={t.rejectReturn} busy={busy} onConfirm={(reason) => save('POST', `/returns/${id}/reject`, { reason })} />}
      {row.status === 'REQUESTED' && can('returns.create') &&
        <ReasonAction label={t.cancelReturn} busy={busy} onConfirm={(reason) => save('POST', `/returns/${id}/cancel`, { reason })} />}

      {row.refunds.length > 0 && <h2>{t.refunds}</h2>}
      {row.refunds.map((r) => (
        <div key={r.id}>
          <p><Money value={r.amount} currency={r.currencyCode} />، {r.status === 'PENDING' ? t.refundPENDING : t[r.status]}</p>
          {r.status === 'PENDING' && canPay && (
            <form method="post" onSubmit={(e) => save('POST', `/refunds/${r.id}/execute`, payoutBody(fields(e)))}>
              <PayoutFields accounts={accounts} />
              <button disabled={busy}>{t.payRefund}</button>
            </form>
          )}
        </div>
      ))}
    </>
  );
}
