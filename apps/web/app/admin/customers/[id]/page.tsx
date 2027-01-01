'use client';
import { useParams } from 'next/navigation';
import { FormEvent, useCallback, useEffect, useState } from 'react';
import { api } from '../../../../lib/api';
import { CustomerLink, CustomerSummary, duplicatesOf, useIdempotencyKey } from '../../../../lib/customers';
import { errorText, useUi } from '../../../../lib/ui';

import { ResetPassword } from '../../../../lib/staff-shop';

interface Profile extends CustomerSummary {
  email: string | null; hasAccount: boolean; mergedInto: CustomerSummary | null; mergedFiles: CustomerSummary[];
  addresses: { id: string; address: string; own: boolean; isDefault: boolean }[];
}

export default function CustomerFile() {
  const { t } = useUi();
  const { id } = useParams<{ id: string }>();
  const [file, setFile] = useState<Profile | null>(null);
  const [permissions, setPermissions] = useState<string[]>([]);
  const [matches, setMatches] = useState<CustomerSummary[] | null>(null);
  const [found, setFound] = useState<CustomerSummary[] | null>(null);
  const [source, setSource] = useState<CustomerSummary | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const keyFor = useIdempotencyKey();

  const fail = useCallback((e: unknown) => setError(errorText(e, t.failed)), [t]);
  const load = useCallback(async () => setFile(await api<Profile>('GET', `/customers/${id}`)), [id]);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  useEffect(() => { api<{ permissions: string[] }>('GET', '/auth/me').then((m) => setPermissions(m.permissions)).catch(() => {}); }, []);

  async function act(work: () => Promise<unknown>) {
    setBusy(true); setError(''); setMatches(null);
    try { await work(); await load(); } catch (e) { setMatches(duplicatesOf(e)); fail(e); }
    setBusy(false);
  }
  const values = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); return Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>; };

  if (!file) return error ? <p className="error" role="alert">{error}</p> : <p>{t.loading}</p>;
  const editable = !file.mergedInto && permissions.includes('customers.manage');
  const canMerge = !file.mergedInto && permissions.includes('customers.merge');

  return (
    <>
      <p><a href="/admin/customers">{t.customers}</a></p>
      <h1>{file.fullName}</h1>
      {file.mergedInto && <p><strong>{t.mergedNote}</strong> <CustomerLink c={file.mergedInto} /></p>}
      {file.hasAccount && <p>{t.hasAccount}</p>}
      {file.hasAccount && <ResetPassword id={file.id} />}
      {error && <p className="error" role="alert">{error}</p>}

      <form method="post" key={`${file.fullName}|${file.phoneNormalized}|${file.email}`} onChange={() => setMatches(null)}
        onSubmit={(e) => {
          const allowDuplicate = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'duplicate';
          const body = { ...values(e), allowDuplicate };
          void act(() => api('PATCH', `/customers/${id}`, body));
        }}>
        <label>{t.name}<input name="fullName" defaultValue={file.fullName} minLength={2} required readOnly={!editable} /></label>
        <label>{t.phone}<input name="phone" type="tel" dir="ltr" defaultValue={file.phoneNormalized} required readOnly={!editable} /></label>
        <label>{t.email}<input name="email" type="email" dir="ltr" defaultValue={file.email ?? ''} readOnly={!editable} /></label>
        {matches && <ul>{matches.map((c) => <li key={c.id}><CustomerLink c={c} /></li>)}</ul>}
        {editable && <div className="row">
          <button disabled={busy}>{t.save}</button>
          {matches && <button className="quiet" value="duplicate" disabled={busy}>{t.saveAnyway}</button>}
        </div>}
      </form>

      <h2>{t.addresses}</h2>
      <ul>{file.addresses.map((a) => (
        <li key={a.id}><div className="row">
          <span>{a.address}</span>
          {a.isDefault && <strong>{t.isDefault}</strong>}
          {editable && a.own && !a.isDefault && <button className="quiet" disabled={busy}
            onClick={() => act(() => api('PUT', `/customers/${id}/addresses/${a.id}/default`))}>{t.makeDefault}</button>}
          {editable && a.own && <button className="quiet" disabled={busy}
            onClick={() => act(() => api('DELETE', `/customers/${id}/addresses/${a.id}`))}>{t.remove}</button>}
        </div></li>
      ))}</ul>
      {editable && (
        <form method="post" onSubmit={(e) => {
          const form = e.currentTarget, body = values(e);
          void act(async () => { await api('POST', `/customers/${id}/addresses`, body, keyFor(body)); form.reset(); });
        }}>
          <label>{t.address}<input name="address" minLength={3} maxLength={300} required /></label>
          <div className="row"><button disabled={busy}>{t.addAddress}</button></div>
        </form>
      )}

      {file.mergedFiles.length > 0 && <>
        <h2>{t.mergedFiles}</h2>
        <ul>{file.mergedFiles.map((c) => <li key={c.id}><CustomerLink c={c} /></li>)}</ul>
      </>}

      {canMerge && <>
        <h2>{t.mergeTitle}</h2>
        <form method="get" onSubmit={(e) => {
          const { q } = values(e); setSource(null); setError('');
          api<CustomerSummary[]>('GET', `/customers?q=${encodeURIComponent(q)}`).then((r) => setFound(r.filter((c) => c.id !== file.id))).catch(fail);
        }}>
          <label>{t.search}<input name="q" type="search" maxLength={100} required /></label>
          <div className="row"><button disabled={busy}>{t.choose}</button></div>
        </form>
        {found && !source && (found.length === 0 ? <p>{t.noCustomers}</p> : (
          <ul>{found.map((c) => <li key={c.id}><div className="row"><CustomerLink c={c} />
            <button className="quiet" onClick={() => setSource(c)}>{t.choose}</button></div></li>)}</ul>
        ))}
        {source && (
          <form method="post" key={source.id} onSubmit={(e) => {
            const body = { sourceId: source.id, verificationNote: values(e).verificationNote };
            void act(async () => { await api('POST', `/customers/${id}/merge`, body, keyFor(body)); setSource(null); setFound(null); });
          }}>
            <p><CustomerLink c={source} /></p>
            <p><strong>{t.mergeWarn}</strong> {file.fullName} <bdi dir="ltr">{file.phoneNormalized}</bdi></p>
            <label>{t.verification}<input name="verificationNote" minLength={5} maxLength={500} required /></label>
            <div className="row">
              <button disabled={busy}>{t.merge}</button>
              <button type="button" className="quiet" onClick={() => setSource(null)}>{t.cancel}</button>
            </div>
          </form>
        )}
      </>}
    </>
  );
}
