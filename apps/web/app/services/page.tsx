'use client';
import { Currency } from '../../lib/billing';
import { Price, useLoad, useShop } from '../../lib/shop';

interface Service { id: string; nameAr: string; nameEn: string; description: string | null; price: string; currencyCode: Currency }
export default function Services() {
  const { s, t, locale } = useShop();
  const { data, error } = useLoad<Service[]>('/shop/services');
  return (
    <>
      <h1>{s.services}</h1>
      <p><a className="button" href="/account#new-request">{s.newRequest}</a></p>
      {error && <p className="error" role="alert">{error}</p>}
      {!data && !error && <p>{t.loading}</p>}
      {data?.length === 0 && <p>{s.none}</p>}
      <ul className="lines">{data?.map((x) => (
        <li key={x.id}><div>
          <strong>{locale === 'ar' ? x.nameAr : x.nameEn}</strong>
          {x.description && <div className="muted">{x.description}</div>}
          <div>{s.startsFrom} <Price value={x.price} currency={x.currencyCode} /></div>
        </div></li>
      ))}</ul>
    </>
  );
}
