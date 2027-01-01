'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { fields } from '../../lib/billing';
import { clampQty, estimate, lineTotal, MAX_QTY } from '../../lib/cart';
import { useSave } from '../../lib/catalog';
import { CartLine, Price, Product, readCart, useShop, VariantName, writeCart } from '../../lib/shop';
import { errorText } from '../../lib/ui';

interface Me { fullName: string; phone: string; addresses: { id: string; address: string }[] }

export default function Cart() {
  const { s, t } = useShop();
  const [lines, setLines] = useState<CartLine[] | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [info, setInfo] = useState<{ taxRatePercent: string; deliveryFeeYER: string } | null>(null);
  const [me, setMe] = useState<Me | null | undefined>(undefined); // undefined: not known yet
  const [fulfil, setFulfil] = useState<'PICKUP' | 'DELIVERY'>('PICKUP');
  const [error, setError] = useState('');
  const { save, error: saveError, busy } = useSave(async () => {});

  const load = useCallback(async () => {
    const cart = readCart();
    // A product that is gone answers 404 and its line shows as unavailable. Any other failure is reported.
    const found = await Promise.all([...new Set(cart.map((l) => l.productId))].map((id) =>
      api<Product>('GET', `/shop/products/${id}`).catch((e) => { if (e.status === 404) return null; throw e; })));
    setProducts(found.filter((p): p is Product => !!p));
    setInfo(await api('GET', '/shop/checkout-info'));
    setLines(cart);
  }, []);
  useEffect(() => { load().catch((e) => setError(errorText(e, t.failed))); }, [load, t]);
  // A plain request: a visitor must be able to see the cart without being sent to the sign-in page.
  useEffect(() => {
    // api() renews an expired access token. Without a session cookie there is nothing to renew.
    if (!document.cookie.includes('csrf_token=')) setMe(null);
    else api<Me>('GET', '/shop/me').then(setMe).catch(() => setMe(null));
  }, []);

  if (!lines || !info) return <p className={error ? 'error' : ''}>{error || t.loading}</p>;
  if (!lines.length) return <><h1>{s.cart}</h1><p>{s.emptyCart} <a href="/">{s.browse}</a></p></>;

  const rows = lines.map((line) => {
    const product = products.find((p) => p.id === line.productId);
    const variant = product?.variants.find((v) => v.id === line.variantId);
    return { ...line, product, variant, price: variant?.available ? variant.priceYER : null };
  });
  const blocked = rows.some((r) => !r.price);
  const sum = estimate(rows.flatMap((r) => (r.price ? [{ priceYER: r.price, quantity: r.quantity }] : [])),
    info.taxRatePercent, fulfil === 'DELIVERY' ? info.deliveryFeeYER : '0');
  const change = (next: CartLine[]) => { writeCart(next); setLines(next); };
  const setQty = (variantId: string, quantity: number) =>
    change(lines.map((l) => (l.variantId === variantId ? { ...l, quantity: clampQty(quantity) } : l)));

  return (
    <>
      <h1>{s.cart}</h1>
      {(error || saveError) && <p className="error" role="alert">{error || saveError}</p>}
      <div className="split cart">
        <ul className="lines">{rows.map((r) => (
          <li key={r.variantId}>
            <span className="frame small">{r.product?.images[0] && <img src={`/api/shop/images/${r.product.images[0]}`} alt="" />}</span>
            <div>
              <strong>{r.product ? <a href={`/product/${r.product.id}`}><bdi>{r.product.name}</bdi></a> : s.out}</strong>
              <div className="muted">{r.variant && <VariantName v={r.variant} />}</div>
              {r.price ? <Price value={lineTotal(r.price, r.quantity)} /> : <span className="error">{s.out}</span>}
              <div className="row">
                <span className="stepper" role="group" aria-label={s.qty}>
                  <button type="button" className="quiet" aria-label={s.less} disabled={r.quantity <= 1} onClick={() => setQty(r.variantId, r.quantity - 1)}>−</button>
                  <output>{r.quantity}</output>
                  <button type="button" className="quiet" aria-label={s.more} disabled={r.quantity >= MAX_QTY} onClick={() => setQty(r.variantId, r.quantity + 1)}>+</button>
                </span>
                <button type="button" className="quiet" onClick={() => change(lines.filter((l) => l.variantId !== r.variantId))}>{s.remove}</button>
              </div>
            </div>
          </li>
        ))}</ul>

        <section className="summary" aria-label={s.summary}>
          <dl className="totals">
            <dt>{s.subtotal}</dt><dd><Price value={sum.subtotal} /></dd>
            <dt>{s.tax}</dt><dd><Price value={sum.tax} /></dd>
            <dt>{s.fee}</dt><dd><Price value={sum.fee} /></dd>
          </dl>
          <p className="total">{s.total}<strong><Price value={sum.total} /></strong><small className="muted">{s.finalNote}</small></p>
          <fieldset className="options">
            <legend>{s.fulfil}</legend>
            {(['PICKUP', 'DELIVERY'] as const).map((value) => (
              <label key={value}><input type="radio" name="fulfil" checked={fulfil === value} onChange={() => setFulfil(value)} /><span>{s[value]}</span></label>
            ))}
          </fieldset>
          {blocked && <p className="error" role="alert">{s.blocked}</p>}
          {me === null && <><p>{s.loginFirst}</p><a className="button" href="/login">{s.login}</a><a href="/register">{s.register}</a></>}
          {me && (
            <form method="post" onSubmit={(e) => {
              const f = fields(e);
              void save('POST', '/shop/me/orders', {
                channel: 'WEBSITE', fulfillmentMethod: fulfil, paymentMethod: f.paymentMethod,
                items: lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
                ...(fulfil === 'DELIVERY' && { delivery: { recipientName: f.recipientName, recipientPhone: f.recipientPhone, address: f.address } }),
              }).then((ok) => { if (ok) { writeCart([]); location.assign('/account'); } });
            }}>
              <label>{s.pay}<select key={fulfil} name="paymentMethod">
                {([fulfil === 'DELIVERY' ? 'CASH_ON_DELIVERY' : 'CASH', 'BANK_TRANSFER'] as const).map((m) => <option key={m} value={m}>{s[m]}</option>)}</select></label>
              {fulfil === 'DELIVERY' && <>
                <label>{s.recipient}<input name="recipientName" required maxLength={100} autoComplete="name" defaultValue={me.fullName} /></label>
                <label>{s.recipientPhone}<input name="recipientPhone" type="tel" dir="ltr" required maxLength={32} autoComplete="tel" defaultValue={me.phone} /></label>
                <label>{s.address}<input name="address" required maxLength={500} list="addresses" autoComplete="street-address" /></label>
                <datalist id="addresses">{me.addresses.map((a) => <option key={a.id} value={a.address} />)}</datalist>
              </>}
              <button disabled={busy || blocked}>{s.place}</button>
            </form>
          )}
        </section>
      </div>
    </>
  );
}
