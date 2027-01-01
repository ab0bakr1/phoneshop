'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { Currency } from './billing';
import { errorText, useUi } from './ui';

interface Account { id: string; bankName: string; accountNumber: string; isActive: boolean }
interface File_ { id: string; fileName: string }

export function usePayFields() {
  const { t } = useUi();
  const [method, setMethod] = useState<'CASH' | 'BANK_TRANSFER'>('CASH');
  const [accounts, setAccounts] = useState<Account[]>([]);
  useEffect(() => { api<Account[]>('GET', '/bank-accounts').then((r) => setAccounts(r.filter((a) => a.isActive))).catch(() => {}); }, []);
  const inputs = <>
    <label>{t.method}<select value={method} onChange={(e) => setMethod(e.target.value as 'CASH')}>
      <option value="CASH">{t.CASH}</option><option value="BANK_TRANSFER">{t.BANK_TRANSFER}</option></select></label>
    <label>{t.amount}<input name="amount" inputMode="decimal" dir="ltr" required /></label>
    <label>{t.currency}<select name="currencyCode"><option value="YER">{t.YER}</option><option value="USD">{t.USD}</option></select></label>
    {method === 'BANK_TRANSFER' && <>
      <label>{t.bankAccount}<select name="bankAccountId" required>
        {accounts.map((a) => <option key={a.id} value={a.id}>{a.bankName} {a.accountNumber}</option>)}</select></label>
      <label>{t.reference}<input name="reference" required maxLength={64} dir="ltr" /></label>
      <label>{t.transferTime}<input name="transferredAt" type="datetime-local" required /></label>
    </>}
  </>;
  const body = (purpose: 'PURCHASE' | 'EXPENSE', documentId: string, f: Record<string, string>) => ({
    method, purpose, currencyCode: f.currencyCode as Currency, amount: f.amount, allocations: [{ documentId, amount: f.amount }],
    // Aden is UTC+3 all year.
    ...(method === 'BANK_TRANSFER' && { transfer: { bankAccountId: f.bankAccountId, transactionReference: f.reference,
      transferredAt: `${f.transferredAt}:00+03:00` } }),
  });
  return { inputs, body };
}

/** Files of one record. They load when opened. */
export function Attachments({ owner, id, canUpload }: { owner: 'PAYMENT_PROOF' | 'EXPENSE' | 'DISBURSEMENT' | 'REPAIR_TICKET' | 'SOFTWARE_REQUEST' | 'BUYBACK_REQUEST'; id: string; canUpload: boolean }) {
  const { t } = useUi();
  const [files, setFiles] = useState<File_[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const keys = useRef(new WeakMap<Blob, string>()); // a resend of the same file keeps its key
  const load = useCallback(async () => setFiles(await api<File_[]>('GET', `/attachments/${owner}/${id}`)), [owner, id]);
  const fail = (e: unknown) => setError(errorText(e, t.failed));

  async function upload(file: File) {
    setError('');
    if (file.size > 5 * 1024 * 1024) { setError(t.fileTooLarge); return; }
    const key = keys.current.get(file) ?? crypto.randomUUID();
    keys.current.set(file, key);
    const form = new FormData();
    form.append('file', file);
    setBusy(true);
    try { await api('POST', `/attachments/${owner}/${id}`, form, { 'idempotency-key': key }); await load(); } catch (e) { fail(e); }
    setBusy(false);
  }

  return (
    <details onToggle={(e) => { if (e.currentTarget.open) load().catch(fail); }}>
      <summary>{t.attachments}</summary>
      {error && <p className="error" role="alert">{error}</p>}
      <ul>{files?.map((f) => <li key={f.id}><a href={`/api/attachments/${f.id}`} download><bdi>{f.fileName}</bdi></a></li>)}</ul>
      {canUpload && <label>{t.addFile}<input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" disabled={busy}
        onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }} /></label>}
    </details>
  );
}
