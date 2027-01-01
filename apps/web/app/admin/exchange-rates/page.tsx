'use client';
import { FormEvent, useCallback, useEffect, useState } from 'react';
import { formatShopDateTime } from '@phoneshop/shared';
import { api, ApiError } from '../../../lib/api';
import { useIdempotencyKey } from '../../../lib/customers';
import { errorText, useUi } from '../../../lib/ui';

interface Rate { id: string; rate: string; effectiveAt: string; approvedBy: string }

export default function ExchangeRates() {
  const { t, locale } = useUi();
  const [current, setCurrent] = useState<Omit<Rate, 'id' | 'approvedBy'> | null | undefined>(undefined);
  const [manage, setManage] = useState(false);
  const [history, setHistory] = useState<Rate[]>([]);
  const [page, setPage] = useState(1);
  const [rate, setRate] = useState('');
  const [previous, setPrevious] = useState(''); // set when the server asks for confirmation
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const keyFor = useIdempotencyKey();

  const fail = useCallback((e: unknown) => setError(errorText(e, t.failed)), [t]);
  const load = useCallback(async () => {
    const [me, now] = await Promise.all([api<{ permissions: string[] }>('GET', '/auth/me'),
      api<{ current: Rate | null }>('GET', '/exchange-rates/current')]);
    const admin = me.permissions.includes('exchange_rates.manage');
    setCurrent(now.current); setManage(admin);
    if (admin) setHistory(await api<Rate[]>('GET', `/exchange-rates?page=${page}`));
  }, [page]);
  useEffect(() => { load().catch(fail); }, [load, fail]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(''); setSaved(false);
    const body = { fromCurrency: 'USD', rate, confirmLargeChange: !!previous };
    try {
      await api('POST', '/exchange-rates', body, keyFor(body));
      setRate(''); setPrevious(''); setSaved(true); setPage(1); await load();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'EXCHANGE_RATE_LARGE_CHANGE')
        setPrevious((err.details as { previousRate: string }).previousRate);
      fail(err);
    }
    setBusy(false);
  }

  const when = (iso: string) => formatShopDateTime(new Date(iso), locale);
  return (
    <>
      <h1>{t.rates}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {current === undefined ? <p>{t.loading}</p> : current === null ? <p>{t.noRate}</p> : (
        <div className="rate">
          {t.currentRate}
          <strong><bdi dir="ltr">1 USD = {current.rate} YER</bdi></strong>
          {t.since} {when(current.effectiveAt)}
        </div>
      )}
      {manage && <>
        <form method="post" onSubmit={submit}>
          <label>{t.newRate}
            <input value={rate} inputMode="decimal" dir="ltr" required
              onChange={(e) => { setRate(e.target.value); setPrevious(''); setError(''); setSaved(false); }} />
          </label>
          {previous && <p>{t.previousRate}: <bdi dir="ltr">{previous}</bdi></p>}
          <div className="row"><button disabled={busy}>{previous ? t.confirmRate : t.approveRate}</button>
            {saved && <span role="status">{t.saved}</span>}</div>
        </form>
        {history.length > 0 && <>
          <h2>{t.history}</h2>
          <div className="scroll"><table>
            <thead><tr><th>{t.rate}</th><th>{t.since}</th><th>{t.approvedBy}</th></tr></thead>
            <tbody>{history.map((r) => (
              <tr key={r.id}><td><bdi dir="ltr">{r.rate}</bdi></td><td>{when(r.effectiveAt)}</td><td>{r.approvedBy}</td></tr>
            ))}</tbody>
          </table></div>
        </>}
        <div className="row">
          <button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{t.prev}</button>
          <button className="quiet" disabled={history.length < 50} onClick={() => setPage(page + 1)}>{t.more}</button>
        </div>
      </>}
    </>
  );
}
