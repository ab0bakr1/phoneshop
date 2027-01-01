'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { fields } from './billing';
import { useSave } from './catalog';
import { usePermissions } from './purchases';
import { useUi } from './ui';

const Alert = ({ text }: { text: string }) => (text ? <p className="error" role="alert">{text}</p> : null);

export function ReceiveDevice({ path, done }: { path: string; done: () => Promise<unknown> }) {
  const { t } = useUi();
  const { save, error, busy } = useSave(done);
  return (
    <form method="post" onSubmit={(e) => { void save('POST', `${path}/receive`, fields(e)); }}>
      <Alert text={error} />
      <label>{t.intakeCondition}<input name="conditionOnIntake" required maxLength={500} /></label>
      <label>{t.accessories}<input name="accessoriesReceived" required maxLength={500} /></label>
      <button disabled={busy}>{t.receiveDevice}</button>
    </form>
  );
}

export function ResetPassword({ id }: { id: string }) {
  const { t } = useUi();
  const permissions = usePermissions();
  const { save, error, busy } = useSave(async () => {});
  const [saved, setSaved] = useState(false);
  if (!permissions.includes('customers.reset_password')) return null;
  return (
    <form method="post" onSubmit={(e) => { const form = e.currentTarget;
      void save('POST', `/customers/${id}/reset-password`, fields(e)).then((ok) => { setSaved(ok); if (ok) form.reset(); }); }}>
      <Alert text={error} />
      <label>{t.resetCustomer}<input name="temporaryPassword" required minLength={8} maxLength={128} autoComplete="off" /></label>
      <div className="row"><button disabled={busy}>{t.save}</button>{saved && <span role="status">{t.saved}</span>}</div>
    </form>
  );
}

export function ProductImages({ id }: { id: string }) {
  const { t } = useUi();
  const permissions = usePermissions();
  const [images, setImages] = useState<string[]>([]);
  const load = useCallback(async () => {
    // The public view lists only active products that are sold online.
    setImages((await api<{ images: string[] }>('GET', `/shop/products/${id}`).catch(() => ({ images: [] }))).images);
  }, [id]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { void load(); }, [load]);
  const manage = permissions.includes('products.manage');
  return (
    <section>
      <h2>{t.images}</h2>
      <Alert text={error} />
      <div className="row">{images.map((image) => (
        <figure key={image}><img className="thumb" src={`/api/shop/images/${image}`} alt="" />
          {manage && <button className="quiet" disabled={busy} onClick={() => save('DELETE', `/product-images/${image}`, {})}>{t.remove}</button>}
        </figure>
      ))}</div>
      {manage && <label>{t.addImage}<input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => {
        const input = e.currentTarget, file = input.files?.[0];
        if (!file) return;
        const body = new FormData(); body.set('file', file);
        api('POST', `/products/${id}/images`, body).then(load).catch(fail).finally(() => { input.value = ''; });
      }} /></label>}
    </section>
  );
}
