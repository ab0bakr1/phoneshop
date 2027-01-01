'use client';
import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { ProductType, VARIANT_CONDITIONS, VariantCondition } from '@phoneshop/shared';
import { api } from '../../../../lib/api';
import { formBody, PriceFields, PriceManager, useCanManage, useSave } from '../../../../lib/catalog';
import { useUi } from '../../../../lib/ui';

interface Named { id: string; name: string }
interface Variant { id: string; sku: string; condition: VariantCondition; color: string | null; storage: string | null;
  salePrice: string; currencyCode: string; isActive: boolean }
interface Product { id: string; name: string; productType: ProductType; isActive: boolean; category: Named; brand: Named | null;
  variants: Variant[] }

import { ProductImages } from '../../../../lib/staff-shop';
export default function ProductPage() {
  const { t } = useUi();
  const { id } = useParams<{ id: string }>();
  const canManage = useCanManage();
  const [product, setProduct] = useState<Product | null>(null);
  const [categories, setCategories] = useState<Named[]>([]);
  const [brands, setBrands] = useState<Named[]>([]);
  const load = useCallback(async () => {
    const [p, c, b] = await Promise.all([api<Product>('GET', `/products/${id}`),
      api<Named[]>('GET', '/categories'), api<Named[]>('GET', '/brands')]);
    setProduct(p); setCategories(c); setBrands(b);
  }, [id]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  const alert = error && <p className="error" role="alert">{error}</p>;
  if (!product) return alert || <p>{t.loading}</p>;

  return (
    <>
      <h1>{product.name}</h1>
      <p>{t[product.productType]} · {product.category.name}{product.brand && ` · ${product.brand.name}`} · {product.isActive ? t.active : t.disabled}</p>
      {alert}
      {canManage && <>
        <details><summary>{t.edit}</summary>
          <form method="post" onSubmit={(e) => {
            const body = formBody(e);
            save('PATCH', `/products/${id}`, { ...body, brandId: body.brandId ?? null });
          }}>
            <label>{t.productName}<input name="name" defaultValue={product.name} maxLength={100} required /></label>
            <label>{t.category}<select name="categoryId" defaultValue={product.category.id}>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
            <label>{t.brand}<select name="brandId" defaultValue={product.brand?.id ?? ''}><option value="">—</option>{brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
            <div className="row"><button disabled={busy}>{t.save}</button>
              <button type="button" className="quiet" disabled={busy}
                onClick={() => save('PATCH', `/products/${id}`, { isActive: !product.isActive })}>{product.isActive ? t.disable : t.enable}</button></div>
          </form>
        </details>
        <details><summary>{t.addVariant}</summary>
          <form method="post" onSubmit={async (e) => { const form = e.currentTarget; if (await save('POST', `/products/${id}/variants`, formBody(e))) form.reset(); }}>
            <label>SKU<input name="sku" dir="ltr" maxLength={64} required /></label>
            <label>{t.condition}<select name="condition">{VARIANT_CONDITIONS.map((v) => <option key={v} value={v}>{t[v]}</option>)}</select></label>
            <label>{t.color}<input name="color" maxLength={40} /></label>
            <label>{t.storage}<input name="storage" maxLength={40} /></label>
            <PriceFields />
            <div className="row"><button disabled={busy}>{t.save}</button></div>
          </form>
        </details>
      </>}
      {product.productType !== 'SPARE_PART' && <ProductImages id={product.id} />}
      <h2>{t.variants}</h2>
      {product.variants.map((v) => (
        <section key={v.id}>
          <p><bdi dir="ltr">{v.sku}</bdi> · {t[v.condition]}{v.color && ` · ${v.color}`}{v.storage && ` · ${v.storage}`} · <strong><bdi dir="ltr">{v.salePrice} {v.currencyCode}</bdi></strong>{!v.isActive && ` · ${t.disabled}`} · <a href={`/admin/stock/${v.id}`}>{t.stock}</a></p>
          {canManage && <div className="row">
            <button className="quiet" disabled={busy} onClick={() => save('PATCH', `/variants/${v.id}`, { isActive: !v.isActive })}>{v.isActive ? t.disable : t.enable}</button>
            <PriceManager path={`/variants/${v.id}`} price={v.salePrice} currency={v.currencyCode} reload={load} />
          </div>}
        </section>
      ))}
    </>
  );
}
