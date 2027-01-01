'use client';
import { useState } from 'react';
import { Badge, Price, Product, useLoad, useShop } from '../lib/shop';

export default function Catalog() {
  const { s, t } = useShop();
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const { data, error } = useLoad<Product[]>(`/shop/products?page=${page}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
  return (
    <>
      <h1>{s.products}</h1>
      <input className="wide" type="search" aria-label={s.search} placeholder={s.search} maxLength={60} value={q}
        onChange={(e) => { setQ(e.target.value); setPage(1); }} />
      {error && <p className="error" role="alert">{error}</p>}
      {!data && !error && <p>{t.loading}</p>}
      {data?.length === 0 && <p>{s.none}</p>}
      <ul className="grid">{data?.map((p) => {
        const inStock = p.variants.filter((v) => v.available && v.priceYER);
        const prices = [...new Set((inStock.length ? inStock : p.variants).flatMap((v) => v.priceYER ?? []))].sort((a, b) => Number(a) - Number(b));
        return (
          <li key={p.id}><a className="card product" href={`/product/${p.id}`}>
            <span className="frame">{p.images[0] ? <img src={`/api/shop/images/${p.images[0]}`} alt="" loading="lazy" /> : <span>{s.noImage}</span>}</span>
            <strong><bdi>{p.name}</bdi></strong>
            {p.brand && <small><bdi>{p.brand}</bdi></small>}
            {prices[0] && <span>{prices.length > 1 && `${s.startsFrom} `}<Price value={prices[0]} /></span>}
            {!inStock.length && <Badge status="OUT" label={s.out} />}
          </a></li>
        );
      })}</ul>
      {(page > 1 || data?.length === 24) && <div className="row">
        <button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{s.prev}</button>
        <span>{s.page} {page}</span>
        <button className="quiet" disabled={(data?.length ?? 0) < 24} onClick={() => setPage(page + 1)}>{s.next}</button>
      </div>}
    </>
  );
}
