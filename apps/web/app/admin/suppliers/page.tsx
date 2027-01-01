'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../../lib/api';
import { formBody, useSave } from '../../../lib/catalog';
import { Supplier, usePermissions } from '../../../lib/purchases';
import { useUi } from '../../../lib/ui';

export default function Suppliers() {
  const { t } = useUi();
  const canManage = usePermissions().includes('purchases.manage');
  const [list, setList] = useState<Supplier[] | null>(null);
  const load = useCallback(async () => setList(await api<Supplier[]>('GET', '/suppliers')), []);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  const fields = (s?: Supplier) => <>
    <label>{t.name}<input name="name" defaultValue={s?.name} maxLength={100} required /></label>
    <label>{t.phone}<input name="phone" defaultValue={s?.phone ?? ''} maxLength={30} dir="ltr" /></label>
    <div className="row"><button disabled={busy}>{t.save}</button></div>
  </>;
  return (
    <>
      <h1>{t.suppliers}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {canManage && <details><summary>{t.addSupplier}</summary>
        <form method="post" onSubmit={async (e) => { const form = e.currentTarget; if (await save('POST', '/suppliers', formBody(e))) form.reset(); }}>{fields()}</form>
      </details>}
      {!list ? <p>{t.loading}</p> : list.length === 0 ? <p>{t.noSuppliers}</p> : list.map((s) => (
        <section key={s.id}>
          <p>{s.name} <bdi dir="ltr">{s.phone}</bdi> {!s.isActive && t.disabled}</p>
          {canManage && <div className="row">
            <button className="quiet" disabled={busy} onClick={() => save('PATCH', `/suppliers/${s.id}`, { isActive: !s.isActive })}>{s.isActive ? t.disable : t.enable}</button>
          </div>}
          {canManage && <details><summary>{t.edit}</summary>
            <form method="post" onSubmit={(e) => { const b = formBody(e); save('PATCH', `/suppliers/${s.id}`, { name: b.name, phone: b.phone ?? null }); }}>{fields(s)}</form>
          </details>}
        </section>
      ))}
    </>
  );
}
