'use client';
import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { api } from '../../../../lib/api';
import { Currency, fields, Money, ReasonAction } from '../../../../lib/billing';
import { useSave } from '../../../../lib/catalog';
import { usePermissions } from '../../../../lib/purchases';
import { useUi } from '../../../../lib/ui';

type Method = 'CASH' | 'CASH_ON_DELIVERY' | 'BANK_TRANSFER';
interface Invoice { id: string; invoiceNumber: string; status: string; currencyCode: Currency; totalAmount: string; returnedAmount: string; paidAmount: string;
  remainingAmount: string; paymentStatus: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID' | null; cancellationReason: string | null; saleId: string | null; repairTicketId: string | null; softwareRequestId: string | null;
  items: { description: string; quantity: string; unitPrice: string; discountAmount: string; taxAmount: string; lineTotal: string }[];
  allocations: { paymentId: string; method: Method; paymentStatus: 'PENDING' | 'CONFIRMED' | 'REJECTED' | 'REVERSED';
    amount: string; currencyCode: Currency; reversedAt: string | null }[] }
interface Account { id: string; bankName: string; accountNumber: string; isActive: boolean }

export default function InvoicePage() {
  const { t } = useUi();
  const { id } = useParams<{ id: string }>();
  const permissions = usePermissions();
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [method, setMethod] = useState<Method>('CASH');
  const load = useCallback(async () => {
    setInvoice(await api<Invoice>('GET', `/invoices/${id}`));
    setAccounts((await api<Account[]>('GET', '/bank-accounts')).filter((a) => a.isActive));
  }, [id]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  if (!invoice) return error ? <p className="error" role="alert">{error}</p> : <p>{t.loading}</p>;
  const currency = invoice.currencyCode;

  return (
    <>
      <h1><bdi dir="ltr">{invoice.invoiceNumber}</bdi></h1>
      {invoice.saleId && <p><a href={`/admin/sales/${invoice.saleId}`}>{t.saleOpen}</a></p>}
      {invoice.softwareRequestId && <p><a href={`/admin/software-requests/${invoice.softwareRequestId}`}>{t.softwareOpen}</a></p>}
      {invoice.repairTicketId && <p><a href={`/admin/repairs/${invoice.repairTicketId}`}>{t.repairOpen}</a></p>}
      {error && <p className="error" role="alert">{error}</p>}
      <p>{t[invoice.paymentStatus ?? 'CANCELLED']}{invoice.cancellationReason && `: ${invoice.cancellationReason}`}</p>
      <div className="rate">{t.remaining}<strong><Money value={invoice.remainingAmount} currency={currency} /></strong>
        {t.total}: <Money value={invoice.totalAmount} currency={currency} />، {t.paid}: <Money value={invoice.paidAmount} currency={currency} />
        {Number(invoice.returnedAmount) > 0 && <>، {t.returned}: <Money value={invoice.returnedAmount} currency={currency} /></>}</div>
      <div className="scroll"><table>
        <thead><tr><th>{t.item}</th><th>{t.quantity}</th><th>{t.price}</th><th>{t.total}</th></tr></thead>
        <tbody>{invoice.items.map((i, n) => (
          <tr key={n}><td>{i.description}</td><td><bdi dir="ltr">{i.quantity}</bdi></td><td><bdi dir="ltr">{i.unitPrice}</bdi></td>
            <td><bdi dir="ltr">{i.lineTotal}</bdi></td></tr>
        ))}</tbody>
      </table></div>

      {invoice.allocations.length > 0 && <div className="scroll"><table>
        <thead><tr><th>{t.method}</th><th>{t.amount}</th><th>{t.status}</th></tr></thead>
        <tbody>{invoice.allocations.map((a, n) => (
          <tr key={n}><td>{t[a.method]}</td><td><Money value={a.amount} currency={a.currencyCode} /></td>
            <td>{t[a.reversedAt ? 'REVERSED' : a.paymentStatus]}</td></tr>
        ))}</tbody>
      </table></div>}

      {invoice.status === 'ISSUED' && invoice.paymentStatus !== 'PAID' && permissions.includes('payments.record_cash') && (
        <form method="post" onSubmit={async (e) => {
          const form = e.currentTarget, f = fields(e);
          const ok = await save('POST', '/payments', { method, currencyCode: f.currencyCode, amount: f.amount,
            allocations: [{ invoiceId: id, amount: f.amount }],
            // Aden is UTC+3 all year.
            ...(method === 'BANK_TRANSFER' && { transfer: { bankAccountId: f.bankAccountId,
              transactionReference: f.reference, transferredAt: `${f.transferredAt}:00+03:00` } }) });
          if (ok) form.reset();
        }}>
          <h2>{t.recordPayment}</h2>
          <label>{t.method}<select value={method} onChange={(e) => setMethod(e.target.value as Method)}>
            {(['CASH', 'CASH_ON_DELIVERY', 'BANK_TRANSFER'] as const).map((m) => <option key={m} value={m}>{t[m]}</option>)}
          </select></label>
          <label>{t.amount}<input name="amount" inputMode="decimal" required /></label>
          <label>{t.currency}<select name="currencyCode" defaultValue={currency}>
            <option value="YER">{t.YER}</option><option value="USD">{t.USD}</option></select></label>
          {method === 'BANK_TRANSFER' && <>
            <label>{t.bankAccount}<select name="bankAccountId" required>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.bankName} {a.accountNumber}</option>)}</select></label>
            <label>{t.reference}<input name="reference" required maxLength={64} /></label>
            <label>{t.transferTime}<input name="transferredAt" type="datetime-local" required /></label>
          </>}
          <button disabled={busy}>{t.recordPayment}</button>
        </form>
      )}
      {invoice.status === 'ISSUED' && !invoice.repairTicketId && !invoice.softwareRequestId && permissions.includes('invoices.cancel') &&
        <ReasonAction label={t.cancelInvoice} busy={busy} onConfirm={(reason) => save('POST', `/invoices/${id}/cancel`, { reason })} />}
    </>
  );
}
