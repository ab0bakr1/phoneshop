'use client';
import { useEffect, useState } from 'react';
import { formatShopDateTime } from '@phoneshop/shared';
import { api } from '../../lib/api';
import { fields } from '../../lib/billing';
import { formBody, useSave } from '../../lib/catalog';
import { Badge, Price, ShopKey, useLoad, useShop } from '../../lib/shop';

interface Me { fullName: string; phone: string; addresses: { id: string; address: string }[] }
interface Order { id: string; status: ShopKey; createdAt: string; totalAmount: string }
interface Request { kind: 'repair' | 'software'; id: string; number: string; status: ShopKey; device: string }

export default function Account() {
  const { s, t, locale } = useShop();
  const [page, setPage] = useState(1);
  const [newOpen, setNewOpen] = useState(false);
  const me = useLoad<Me>('/shop/me');
  const orders = useLoad<Order[]>(`/shop/me/orders?page=${page}`);
  const requests = useLoad<Request[]>('/shop/me/requests');
  const { save, error, busy } = useSave(async () => { await Promise.all([me.reload(), requests.reload()]); });
  const ready = !!me.data;
  useEffect(() => {
    if (ready && location.hash === '#new-request') { setNewOpen(true); document.getElementById('new-request')?.scrollIntoView(); }
  }, [ready]);
  if (!me.data) return <p className={me.error ? 'error' : ''}>{me.error || t.loading}</p>;
  return (
    <>
      <h1><bdi>{me.data.fullName}</bdi></h1>
      <div className="row">
        <a href="/account/notifications">{s.notifications}</a>
        <a href="/change-password">{s.changePassword}</a>
        <button className="quiet" onClick={() => api('POST', '/auth/logout').then(() => location.assign('/'))}>{s.logout}</button>
      </div>
      {(error || orders.error || requests.error) && <p className="error" role="alert">{error || orders.error || requests.error}</p>}

      <h2>{s.orders}</h2>
      {orders.data?.length === 0 && <p>{s.noOrders} <a href="/">{s.browse}</a></p>}
      <ul className="lines">{orders.data?.map((o) => (
        <li key={o.id}><a className="entry" href={`/account/orders/${o.id}`}>
          <span>{formatShopDateTime(new Date(o.createdAt), locale)}</span>
          <Badge status={o.status} />
          <Price value={o.totalAmount} />
        </a></li>
      ))}</ul>
      {(page > 1 || orders.data?.length === 20) && <div className="row">
        <button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{s.prev}</button>
        <span>{s.page} {page}</span>
        <button className="quiet" disabled={(orders.data?.length ?? 0) < 20} onClick={() => setPage(page + 1)}>{s.next}</button>
      </div>}

      <h2>{s.requests}</h2>
      {requests.data?.length === 0 && <p>{s.noRequests}</p>}
      <ul className="lines">{requests.data?.map((r) => (
        <li key={r.id}><a className="entry" href={`/account/requests/${r.kind}/${r.id}`}>
          <bdi dir="ltr">{r.number}</bdi>
          <Badge status={r.status} />
          <bdi>{r.device}</bdi>
        </a></li>
      ))}</ul>
      <details id="new-request" open={newOpen} onToggle={(e) => setNewOpen(e.currentTarget.open)}>
        <summary>{s.newRequest}</summary>
        <form method="post" onSubmit={(e) => {
          const form = e.currentTarget, { kind, ...body } = formBody(e);
          void save('POST', `/shop/me/requests/${kind}`, body).then((ok) => { if (ok) { form.reset(); setNewOpen(false); } });
        }}>
          <label>{s.requests}<select name="kind"><option value="repair">{s.repair}</option><option value="software">{s.software}</option></select></label>
          <label>{s.brand}<input name="deviceBrand" required maxLength={60} /></label>
          <label>{s.model}<input name="deviceModel" required maxLength={60} /></label>
          <label>{s.imei}<input name="imei" dir="ltr" inputMode="numeric" maxLength={20} /></label>
          <label>{s.problem}<textarea name="problemDescription" rows={3} required maxLength={1000} /></label>
          <button disabled={busy}>{s.send}</button>
        </form>
      </details>

      <h2>{s.addresses}</h2>
      <ul className="lines">{me.data.addresses.map((a) => (
        <li key={a.id}><span className="entry"><span>{a.address}</span>
          <button className="quiet" disabled={busy} onClick={() => save('DELETE', `/shop/me/addresses/${a.id}`, {})}>{s.remove}</button></span></li>
      ))}</ul>
      <form method="post" onSubmit={(e) => { const form = e.currentTarget; void save('POST', '/shop/me/addresses', fields(e)).then((ok) => { if (ok) form.reset(); }); }}>
        <label>{s.address}<input name="address" required maxLength={500} /></label><button disabled={busy}>{s.addAddress}</button>
      </form>
    </>
  );
}
