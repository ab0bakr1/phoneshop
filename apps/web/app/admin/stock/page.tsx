'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../../lib/api';
import { formBody, useSave } from '../../../lib/catalog';
import { useUi } from '../../../lib/ui';

interface Row { id: string; variantId: string; sku: string; quantityDelta: string; reason: string; requestedBy: string }

export default function AdjustmentsPage() {
  const { t } = useUi();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [page, setPage] = useState(1);
  const load = useCallback(async () => setRows(await api<Row[]>('GET', `/stock/adjustments?page=${page}`)), [page]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  const alert = error && <p className="error" role="alert">{error}</p>;
  if (!rows) return alert || <p>{t.loading}</p>;
  return (
    <>
      <h1>{t.adjustments}</h1>
      {alert}
      {rows.length === 0 && <p>{t.noPending}</p>}
      {rows.map((r) => (
        <section key={r.id}>
          <p><a href={`/admin/stock/${r.variantId}`}><bdi dir="ltr">{r.sku}</bdi></a> · <strong><bdi dir="ltr">{r.quantityDelta}</bdi></strong> · {r.reason} · {r.requestedBy}</p>
          <form method="post" onSubmit={(e) => { const b = formBody(e); save('POST', `/stock/adjustments/${r.id}/approve`, b.unitCost ? b : {}); }}>
            {Number(r.quantityDelta) > 0 && <details><summary>{t.unitCost}</summary>
              <label>{t.unitCost}<input name="unitCost" inputMode="decimal" dir="ltr" /></label>
              <label>{t.currency}<select name="currencyCode"><option value="YER">{t.YER}</option><option value="USD">{t.USD}</option></select></label>
            </details>}
            <div className="row"><button disabled={busy}>{t.approve}</button></div>
          </form>
          <details><summary>{t.reject}</summary>
            <form method="post" onSubmit={(e) => save('POST', `/stock/adjustments/${r.id}/reject`, formBody(e))}>
              <label>{t.reason}<input name="reason" minLength={3} maxLength={300} required /></label>
              <div className="row"><button disabled={busy}>{t.reject}</button></div>
            </form>
          </details>
        </section>
      ))}
      <div className="row">
        <button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{t.prev}</button>
        <button className="quiet" disabled={rows.length < 50} onClick={() => setPage(page + 1)}>{t.more}</button>
      </div>
    </>
  );
}
