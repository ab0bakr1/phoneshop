'use client';
import { FormEvent, useEffect, useState } from 'react';
import { api } from '../../../lib/api';
import { CustomerLink, CustomerSummary, duplicatesOf, useIdempotencyKey } from '../../../lib/customers';
import { errorText, useUi } from '../../../lib/ui';

export default function Customers() {
  const { t } = useUi();
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [list, setList] = useState<CustomerSummary[] | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [adding, setAdding] = useState(false);
  const [matches, setMatches] = useState<CustomerSummary[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const keyFor = useIdempotencyKey();

  useEffect(() => { api<{ permissions: string[] }>('GET', '/auth/me')
    .then((m) => setCanManage(m.permissions.includes('customers.manage'))).catch(() => {}); }, []);
  useEffect(() => {
    let stale = false; // an older, slower search must not replace a newer one
    const timer = setTimeout(() => api<CustomerSummary[]>('GET', `/customers?page=${page}&q=${encodeURIComponent(q)}`)
      .then((r) => { if (!stale) { setList(r); setError(''); } })
      .catch((e) => { if (!stale) setError(errorText(e, t.failed)); }), 300);
    return () => { stale = true; clearTimeout(timer); };
  }, [q, page, t]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const allowDuplicate = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'duplicate';
    const body = { ...Object.fromEntries(new FormData(e.currentTarget)), allowDuplicate };
    setBusy(true); setError('');
    try {
      const { id } = await api<{ id: string }>('POST', '/customers', body, keyFor(body));
      location.assign(`/admin/customers/${id}`);
    } catch (err) {
      setMatches(duplicatesOf(err)); setError(errorText(err, t.failed)); setBusy(false);
    }
  }

  return (
    <>
      <div className="row"><h1>{t.customers}</h1>{canManage && <button onClick={() => setAdding(true)}>{t.addCustomer}</button>}</div>
      {error && <p className="error" role="alert">{error}</p>}
      {adding && (
        <form method="post" onSubmit={submit} onChange={() => setMatches(null)}>
          <label>{t.name}<input name="fullName" minLength={2} maxLength={100} required /></label>
          <label>{t.phone}<input name="phone" type="tel" dir="ltr" required /></label>
          <label>{t.email}<input name="email" type="email" dir="ltr" /></label>
          {matches && <ul>{matches.map((c) => <li key={c.id}><CustomerLink c={c} /></li>)}</ul>}
          <div className="row">
            <button disabled={busy}>{t.save}</button>
            {matches && <button className="quiet" value="duplicate" disabled={busy}>{t.createAnyway}</button>}
            <button type="button" className="quiet" onClick={() => { setAdding(false); setMatches(null); setError(''); }}>{t.cancel}</button>
          </div>
        </form>
      )}
      <label>{t.search}<input type="search" value={q} maxLength={100} onChange={(e) => { setQ(e.target.value); setPage(1); }} /></label>
      {!list ? <p>{t.loading}</p> : list.length === 0 ? <p>{t.noCustomers}</p> : (
        <ul>{list.map((c) => <li key={c.id}><CustomerLink c={c} /></li>)}</ul>
      )}
      <div className="row">
        <button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{t.prev}</button>
        <button className="quiet" disabled={(list?.length ?? 0) < 50} onClick={() => setPage(page + 1)}>{t.more}</button>
      </div>
    </>
  );
}
