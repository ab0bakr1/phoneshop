'use client';
import { useState } from 'react';
import { useParams } from 'next/navigation';
import { addLine } from '../../../lib/cart';
import { Price, Product, readCart, useLoad, useShop, VariantName, writeCart } from '../../../lib/shop';

export default function ProductPage() {
  const { s, t } = useShop();
  const { id } = useParams<{ id: string }>();
  const { data: p, error } = useLoad<Product>(`/shop/products/${id}`);
  const [shown, setShown] = useState(0);
  const [picked, setPicked] = useState('');
  const [note, setNote] = useState<'added' | 'maxQty' | 'maxLines' | ''>('');
  if (!p) return <p className={error ? 'error' : ''}>{error || t.loading}</p>;

  const buyable = p.variants.filter((v) => v.available && v.priceYER);
  const chosen = buyable.find((v) => v.id === picked) ?? buyable[0];
  const add = () => {
    const r = addLine(readCart(), p.id, chosen.id);
    if (r.ok) writeCart(r.lines);
    setNote(r.ok ? 'added' : 'reason' in r && r.reason === 'MAX_QTY' ? 'maxQty' : 'maxLines');
  };
  return (
    <div className="split">
      <div>
        <span className="frame large">{p.images[shown] ? <img src={`/api/shop/images/${p.images[shown]}`} alt={p.name} /> : <span>{s.noImage}</span>}</span>
        {p.images.length > 1 && <div className="row">{p.images.map((image, n) => (
          <button key={image} className="pick" aria-pressed={n === shown} aria-label={`${p.name} ${n + 1}`} onClick={() => setShown(n)}>
            <img src={`/api/shop/images/${image}`} alt="" /></button>
        ))}</div>}
      </div>
      <div>
        <h1><bdi>{p.name}</bdi></h1>
        <p className="muted">{p.brand && <><bdi>{p.brand}</bdi>، </>}{p.category}</p>
        <fieldset className="options">
          <legend>{s.choose}</legend>
          {p.variants.map((v) => (
            <label key={v.id}>
              <input type="radio" name="variant" checked={chosen?.id === v.id} disabled={!v.available || !v.priceYER}
                onChange={() => { setPicked(v.id); setNote(''); }} />
              <span><VariantName v={v} /></span>
              {v.available && v.priceYER ? <Price value={v.priceYER} /> : <span className="muted">{s.out}</span>}
            </label>
          ))}
        </fieldset>
        <button className="wide" disabled={!chosen} onClick={add}>{chosen ? s.add : s.out}</button>
        <p role="status">{note && <>{s[note]} {note === 'added' && <a href="/cart">{s.goCart}</a>}</>}</p>
      </div>
    </div>
  );
}
