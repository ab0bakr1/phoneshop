'use client';
import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { api } from '../../../../lib/api';
import { formBody, useSave } from '../../../../lib/catalog';
import { DeviceCosts } from '../../../../lib/device-costs';
import { useUi } from '../../../../lib/ui';

type Status = 'AVAILABLE' | 'RESERVED' | 'SOLD' | 'PENDING_INSPECTION' | 'WRITTEN_OFF' | 'RECEIPT_REVERSED';
interface Levels { sku: string; name: string; stockType: 'SERIALIZED' | 'QUANTITY'; quantity: string; reservedQuantity: string;
  averageCostYER?: string | null; units: { id: string; imei: string | null; serialNumber: string | null; status: Status }[] }

export default function StockPage() {
  const { t } = useUi();
  const { variantId } = useParams<{ variantId: string }>();
  const [data, setData] = useState<Levels | null>(null);
  const [can, setCan] = useState<string[]>([]);
  const [sent, setSent] = useState(false);
  const load = useCallback(async () => setData(await api<Levels>('GET', `/stock/variants/${variantId}`)), [variantId]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => {
    load().catch(fail);
    api<{ permissions: string[] }>('GET', '/auth/me').then((m) => setCan(m.permissions)).catch(fail);
  }, [load, fail]);
  const alert = error && <p className="error" role="alert">{error}</p>;
  if (!data) return alert || <p>{t.loading}</p>;
  const serialized = data.stockType === 'SERIALIZED';
  const request = async (body: object) => { setSent(false); const ok = await save('POST', '/stock/adjustments', { variantId, ...body }); setSent(ok); return ok; };

  return (
    <>
      <h1>{data.name} · <bdi dir="ltr">{data.sku}</bdi></h1>
      {!serialized && <p>{t.quantity}: <bdi dir="ltr">{data.quantity}</bdi> · {t.reserved}: <bdi dir="ltr">{data.reservedQuantity}</bdi>
        {data.averageCostYER && <> · {t.avgCost}: <bdi dir="ltr">{data.averageCostYER}</bdi></>}</p>}
      {alert}
      {sent && <p role="status">{t.sent}</p>}
      {can.includes('stock.adjust.approve') && <details><summary>{t.openingBalance}</summary>
        <form method="post" onSubmit={async (e) => {
          const form = e.currentTarget; const { quantity, ...body } = formBody(e);
          if (await save('POST', '/stock/opening', { variantId, ...body, ...(quantity && { quantity: Number(quantity) }) })) form.reset();
        }}>
          {serialized ? <>
            <label>IMEI<input name="imei" dir="ltr" inputMode="numeric" pattern="\d{14,16}" /></label>
            <label>Serial<input name="serialNumber" dir="ltr" maxLength={64} /></label>
          </> : <label>{t.quantity}<input name="quantity" type="number" min={1} max={100000} step={1} required /></label>}
          <label>{t.unitCost}<input name="unitCost" inputMode="decimal" dir="ltr" required /></label>
          <label>{t.currency}<select name="currencyCode"><option value="YER">{t.YER}</option><option value="USD">{t.USD}</option></select></label>
          <label>{t.reason}<input name="reason" minLength={3} maxLength={300} required /></label>
          <div className="row"><button disabled={busy}>{t.save}</button></div>
        </form>
      </details>}
      {!serialized && can.includes('stock.adjust.request') && <details><summary>{t.requestAdjust}</summary>
        <form method="post" onSubmit={async (e) => {
          const form = e.currentTarget; const b = formBody(e);
          if (await request({ reason: b.reason, quantityDelta: Number(b.quantityDelta) })) form.reset();
        }}>
          <label>{t.delta}<input name="quantityDelta" type="number" step={1} min={-100000} max={100000} required /></label>
          <label>{t.reason}<input name="reason" minLength={3} maxLength={300} required /></label>
          <div className="row"><button disabled={busy}>{t.requestAdjust}</button></div>
        </form>
      </details>}
      {serialized && <h2>{t.devices}</h2>}
      {data.units.map((u) => {
        const delta = u.status === 'AVAILABLE' ? -1 : u.status === 'WRITTEN_OFF' ? 1 : 0;
        return (
          <section key={u.id}>
            {can.includes('cost.view') && <DeviceCosts unitId={u.id} permissions={can}
              inStock={['AVAILABLE', 'RESERVED', 'PENDING_INSPECTION'].includes(u.status)} />}
            <p><bdi dir="ltr">{u.imei ?? u.serialNumber ?? u.id.slice(0, 8)}</bdi> · {t[u.status]}</p>
            {delta !== 0 && can.includes('stock.adjust.request') && <details><summary>{delta < 0 ? t.writeOff : t.restore}</summary>
              <form method="post" onSubmit={(e) => request({ productUnitId: u.id, quantityDelta: delta, ...formBody(e) })}>
                <label>{t.reason}<input name="reason" minLength={3} maxLength={300} required /></label>
                <div className="row"><button disabled={busy}>{t.requestAdjust}</button></div>
              </form>
            </details>}
          </section>
        );
      })}
    </>
  );
}
