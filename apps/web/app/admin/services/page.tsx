'use client';
import { useCallback, useEffect, useState } from 'react';
import { SERVICE_TYPES, ServiceType } from '@phoneshop/shared';
import { api } from '../../../lib/api';
import { formBody, PriceFields, PriceManager, useCanManage, useSave } from '../../../lib/catalog';
import { useUi } from '../../../lib/ui';

interface Service { id: string; code: string; nameAr: string; nameEn: string; description: string | null; serviceType: ServiceType;
  price: string; currencyCode: string; isActive: boolean }

export default function Services() {
  const { t, locale } = useUi();
  const canManage = useCanManage();
  const [list, setList] = useState<Service[] | null>(null);
  const load = useCallback(async () => setList(await api<Service[]>('GET', '/services')), []);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);

  const names = (s?: Service) => (
    <>
      <label>{t.nameAr}<input name="nameAr" dir="rtl" defaultValue={s?.nameAr} maxLength={100} required /></label>
      <label>{t.nameEn}<input name="nameEn" dir="ltr" defaultValue={s?.nameEn} maxLength={100} required /></label>
      <label>{t.description}<input name="description" defaultValue={s?.description ?? ''} maxLength={500} /></label>
    </>
  );

  return (
    <>
      <h1>{t.services}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {canManage && <details><summary>{t.addService}</summary>
        <form method="post" onSubmit={async (e) => { const form = e.currentTarget; if (await save('POST', '/services', formBody(e))) form.reset(); }}>
          <label>{t.code}<input name="code" dir="ltr" maxLength={64} required /></label>
          {names()}
          <label>{t.serviceType}<select name="serviceType">{SERVICE_TYPES.map((v) => <option key={v} value={v}>{t[v]}</option>)}</select></label>
          <PriceFields />
          <div className="row"><button disabled={busy}>{t.save}</button></div>
        </form>
      </details>}
      {!list ? <p>{t.loading}</p> : list.length === 0 ? <p>{t.noServices}</p> : list.map((s) => (
        <section key={s.id}>
          <p>{locale === 'ar' ? s.nameAr : s.nameEn} · <bdi dir="ltr">{s.code}</bdi> · {t[s.serviceType]} · {t.startsFrom} <strong><bdi dir="ltr">{s.price} {s.currencyCode}</bdi></strong>{!s.isActive && ` · ${t.disabled}`}</p>
          {canManage && <div className="row">
            <details><summary>{t.edit}</summary>
              <form method="post" onSubmit={(e) => {
                const body = formBody(e);
                save('PATCH', `/services/${s.id}`, { ...body, description: body.description ?? null });
              }}>
                {names(s)}
                <div className="row"><button disabled={busy}>{t.save}</button>
                  <button type="button" className="quiet" disabled={busy}
                    onClick={() => save('PATCH', `/services/${s.id}`, { isActive: !s.isActive })}>{s.isActive ? t.disable : t.enable}</button></div>
              </form>
            </details>
            <PriceManager path={`/services/${s.id}`} price={s.price} currency={s.currencyCode} reload={load} />
          </div>}
        </section>
      ))}
    </>
  );
}
