'use client';
import { useCallback, useEffect, useState } from 'react';
import { PRODUCT_TYPES, ProductType } from '@phoneshop/shared';
import { api } from '../../../lib/api';
import { formBody, useCanManage, useSave } from '../../../lib/catalog';
import { useUi } from '../../../lib/ui';

interface Named { id: string; name: string }
interface Product extends Named { productType: ProductType; isActive: boolean; brand: Named | null }

export default function Products() {
  const { t } = useUi();
  const canManage = useCanManage();
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [list, setList] = useState<Product[] | null>(null);
  const [categories, setCategories] = useState<Named[]>([]);
  const [brands, setBrands] = useState<Named[]>([]);
  const load = useCallback(async () => {
    const [c, b] = await Promise.all([api<Named[]>('GET', '/categories'), api<Named[]>('GET', '/brands')]);
    setCategories(c); setBrands(b);
  }, []);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  useEffect(() => {
    let stale = false; // an older, slower search must not replace a newer one
    const timer = setTimeout(() => api<Product[]>('GET', `/products?page=${page}&q=${encodeURIComponent(q)}`)
      .then((r) => { if (!stale) setList(r); }).catch((e) => { if (!stale) fail(e); }), 300);
    return () => { stale = true; clearTimeout(timer); };
  }, [q, page, fail]);

  return (
    <>
      <h1>{t.products}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {canManage && <>
        {(['categories', 'brands'] as const).map((kind) => (
          <details key={kind}><summary>{kind === 'categories' ? t.addCategory : t.addBrand}</summary>
            <form method="post" onSubmit={async (e) => { const form = e.currentTarget; if (await save('POST', `/${kind}`, formBody(e))) form.reset(); }}>
              <label>{t.name}<input name="name" maxLength={100} required /></label>
              <div className="row"><button disabled={busy}>{t.save}</button></div>
            </form>
          </details>
        ))}
        <details><summary>{t.addProduct}</summary>
          <form method="post" onSubmit={async (e) => {
            const form = e.currentTarget;
            const body = formBody(e);
            // Filter to the new product, so that its variants can be added.
            if (await save('POST', '/products', body)) { form.reset(); setQ(String(body.name)); setPage(1); }
          }}>
            <label>{t.productName}<input name="name" maxLength={100} required /></label>
            <label>{t.productType}<select name="productType">{PRODUCT_TYPES.map((v) => <option key={v} value={v}>{t[v]}</option>)}</select></label>
            <label>{t.category}<select name="categoryId" required>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
            <label>{t.brand}<select name="brandId"><option value="">—</option>{brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
            <div className="row"><button disabled={busy || categories.length === 0}>{t.save}</button></div>
          </form>
        </details>
      </>}
      <label>{t.searchProducts}<input type="search" value={q} maxLength={100} onChange={(e) => { setQ(e.target.value); setPage(1); }} /></label>
      {!list ? <p>{t.loading}</p> : list.length === 0 ? <p>{t.noProducts}</p> : (
        <ul>{list.map((p) => (
          <li key={p.id}><a href={`/admin/products/${p.id}`}>{p.name}</a> · {t[p.productType]}{p.brand && ` · ${p.brand.name}`}{!p.isActive && ` · ${t.disabled}`}</li>
        ))}</ul>
      )}
      <div className="row">
        <button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{t.prev}</button>
        <button className="quiet" disabled={(list?.length ?? 0) < 50} onClick={() => setPage(page + 1)}>{t.more}</button>
      </div>
    </>
  );
}
