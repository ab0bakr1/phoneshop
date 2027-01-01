'use client';
import { useState } from 'react';
import { useUi } from './ui';

export interface PayoutAccount { id: string; bankName: string; accountNumber: string; isActive: boolean }

/** How money leaves the shop; the currency is fixed by the original payment. */
export function PayoutFields({ accounts }: { accounts: PayoutAccount[] }) {
  const { t } = useUi();
  const [method, setMethod] = useState('CASH');
  return (
    <>
      <label>{t.method}<select name="method" value={method} onChange={(e) => setMethod(e.target.value)}>
        <option value="CASH">{t.CASH}</option><option value="BANK_TRANSFER">{t.BANK_TRANSFER}</option></select></label>
      {method === 'BANK_TRANSFER' && <>
        <label>{t.bankAccount}<select name="bankAccountId" required>
          {accounts.filter((a) => a.isActive).map((a) => <option key={a.id} value={a.id}>{a.bankName} {a.accountNumber}</option>)}</select></label>
        <label>{t.reference}<input name="reference" required maxLength={64} /></label>
        <label>{t.transferTime}<input name="transferredAt" type="datetime-local" required /></label>
      </>}
    </>
  );
}

export const payoutBody = (f: Record<string, string>) => ({ method: f.method,
  // Aden is UTC+3 all year.
  ...(f.method === 'BANK_TRANSFER' && { transfer: { bankAccountId: f.bankAccountId, transactionReference: f.reference,
    transferredAt: `${f.transferredAt}:00+03:00` } }) });
