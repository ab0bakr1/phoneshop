'use client';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { formatShopDateTime } from '@phoneshop/shared';
import { api } from './api';
import { useIdempotencyKey } from './customers';
import { errorText, useUi } from './ui';

export function useCanManage() {
  const [can, setCan] = useState(false);
  useEffect(() => { api<{ permissions: string[] }>('GET', '/auth/me')
    .then((m) => setCan(m.permissions.includes('products.manage'))).catch(() => {}); }, []);
  return can;
}

/** One submit at a time; a resend of the same content keeps its Idempotency-Key. Resolves to true on success. */
export function useSave(reload: () => Promise<unknown>) {
  const { t } = useUi();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const keyFor = useIdempotencyKey();
  const done = useRef(0); // a new key after success: the same content sent again later is a new operation
  const fail = useCallback((e: unknown) => setError(errorText(e, t.failed)), [t]);
  async function save(method: string, path: string, body: object) {
    setBusy(true); setError('');
    let ok = false;
    try { await api(method, path, body, keyFor({ method, path, body, n: done.current })); done.current++; ok = true; await reload(); }
    catch (e) { fail(e); }
    setBusy(false);
    return ok;
  }
  return { save, fail, error, busy };
}

/** Form values; empty optional fields are left out. */
export const formBody = (e: FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  return Object.fromEntries([...new FormData(e.currentTarget)].filter(([, v]) => v !== ''));
};

export function PriceFields({ price, currency }: { price?: string; currency?: string }) {
  const { t } = useUi();
  return (
    <>
      <label>{t.price}<input name="price" inputMode="decimal" dir="ltr" defaultValue={price} required /></label>
      <label>{t.currency}
        <select name="currencyCode" defaultValue={currency ?? 'YER'}><option value="YER">{t.YER}</option><option value="USD">{t.USD}</option></select>
      </label>
    </>
  );
}

interface Change { id: string; oldPrice: string | null; oldCurrencyCode: string | null; newPrice: string; newCurrencyCode: string;
  effectiveAt: string; changedBy: string }

/** Price change and history, for a variant or a service. `path` is e.g. /variants/<id>. */
export function PriceManager({ path, price, currency, reload }:
  { path: string; price: string; currency: string; reload: () => Promise<unknown> }) {
  const { t, locale } = useUi();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Change[]>([]);
  const [page, setPage] = useState(1);
  const load = useCallback(async () => setRows(await api<Change[]>('GET', `${path}/price-history?page=${page}`)), [path, page]);
  const { save, fail, error, busy } = useSave(async () => { await Promise.all([reload(), load()]); });
  useEffect(() => { if (open) load().catch(fail); }, [open, load, fail]);
  if (!open) return <button className="quiet" onClick={() => setOpen(true)}>{t.changePrice} / {t.showHistory}</button>;
  return (
    <div>
      {error && <p className="error" role="alert">{error}</p>}
      <form method="post" onSubmit={(e) => save('PUT', `${path}/price`, formBody(e))}>
        <PriceFields key={price + currency} price={price} currency={currency} />
        <div className="row"><button disabled={busy}>{t.changePrice}</button>
          <button type="button" className="quiet" onClick={() => setOpen(false)}>{t.cancel}</button></div>
      </form>
      <div className="scroll"><table>
        <thead><tr><th>{t.oldPrice}</th><th>{t.newPrice}</th><th>{t.when}</th><th>{t.changedBy}</th></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.id}>
            <td>{r.oldPrice ? <bdi dir="ltr">{r.oldPrice} {r.oldCurrencyCode}</bdi> : '—'}</td>
            <td><bdi dir="ltr">{r.newPrice} {r.newCurrencyCode}</bdi></td>
            <td>{formatShopDateTime(new Date(r.effectiveAt), locale)}</td><td>{r.changedBy}</td>
          </tr>
        ))}</tbody>
      </table></div>
      <div className="row">
        <button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{t.prev}</button>
        <button className="quiet" disabled={rows.length < 50} onClick={() => setPage(page + 1)}>{t.more}</button>
      </div>
    </div>
  );
}
