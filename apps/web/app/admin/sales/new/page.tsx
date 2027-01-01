'use client';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '../../../../lib/api';
import { Currency, fields, Money } from '../../../../lib/billing';
import { useIdempotencyKey } from '../../../../lib/customers';
import { usePermissions } from '../../../../lib/purchases';
import { errorText, useUi } from '../../../../lib/ui';

interface Variant { id: string; sku: string; stockType: string; salePrice: string; currencyCode: Currency; isActive: boolean }
interface Product { id: string; name: string; isActive: boolean; variants: Variant[] }
interface Unit { id: string; imei: string | null; serialNumber: string | null; status: string }
interface Line { variantId: string; productUnitId?: string; label: string; quantity: string; discount: string; days: string; price: string; currency: Currency }
interface Customer { id: string; fullName: string; phoneNormalized: string }
interface Account { id: string; bankName: string; accountNumber: string; isActive: boolean }

export default function NewSalePage() {
  const { t } = useUi();
  const router = useRouter();
  const keyFor = useIdempotencyKey();
  const discounts = usePermissions().includes('discounts.grant');
  const [products, setProducts] = useState<Product[] | null>(null);
  const [units, setUnits] = useState<{ variant: Variant; name: string; list: Unit[] } | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [currencyCode, setCurrency] = useState<Currency>('YER');
  const [orderDiscount, setOrderDiscount] = useState('');
  const [method, setMethod] = useState<'CASH' | 'BANK_TRANSFER'>('CASH');
  const [accounts, setAccounts] = useState<Account[]>([]);
  // A total is only valid for the exact cart it was quoted for, even if a reply arrives late.
  const [quoted, setQuoted] = useState<{ key: string; total: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<unknown>) {
    setBusy(true); setError('');
    try { await work(); } catch (e) { setError(errorText(e, t.failed)); }
    setBusy(false);
  }
  useEffect(() => { run(async () => setAccounts((await api<Account[]>('GET', '/bank-accounts')).filter((a) => a.isActive))); }, []);
  const cart = () => ({ currencyCode, ...(customerId && { customerId }), ...(orderDiscount && { orderDiscount }),
    items: lines.map((l) => ({ variantId: l.variantId, productUnitId: l.productUnitId, quantity: Number(l.quantity),
      ...(l.discount && { discountAmount: l.discount }), ...(l.days && { warrantyDays: Number(l.days) }) })) });
  const total = quoted && quoted.key === JSON.stringify(cart()) ? quoted.total : null;
  const quote = () => { const body = cart(); run(async () => setQuoted({ key: JSON.stringify(body),
    total: (await api<{ totalAmount: string }>('POST', '/sales/quote', { ...body, payments: [] })).totalAmount })); };
  const edit = (n: number, change: Partial<Line>) => setLines(lines.map((l, i) => (i === n ? { ...l, ...change } : l)));
  const add = (variant: Variant, label: string, productUnitId?: string) => {
    const variantId = variant.id;
    if (lines.some((l) => l.variantId === variantId && l.productUnitId === productUnitId)) return;
    setLines([...lines, { variantId, productUnitId, label, quantity: '1', discount: '', days: '', price: variant.salePrice, currency: variant.currencyCode }]);
  };
  const pick = (variant: Variant, name: string) => variant.stockType !== 'SERIALIZED' ? add(variant, `${name} (${variant.sku})`)
    : run(async () => {
      const stock = await api<{ units: Unit[] }>('GET', `/stock/variants/${variant.id}`);
      setUnits({ variant, name, list: stock.units.filter((u) => u.status === 'AVAILABLE') });
    });

  return (
    <>
      <h1>{t.saleNew}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="pos">
      <div className="pos-items">
      <form method="post" className="search" onSubmit={(e) => { const q = fields(e).q; run(async () => setProducts(await api<Product[]>('GET', `/products?q=${encodeURIComponent(q)}`))); }}>
        <label>{t.saleFind}<input name="q" required maxLength={100} /></label>
        <button disabled={busy}>{t.find}</button>
      </form>
      {products && (() => {
        const found = products.filter((p) => p.isActive).flatMap((p) => p.variants.filter((v) => v.isActive).map((v) => ({ p, v })));
        return found.length === 0 ? <p>{t.saleNone}</p> : <ul className="results">{found.map(({ p, v }) => (
          <li key={v.id}><span>{p.name} <bdi dir="ltr">{v.sku}</bdi></span><Money value={v.salePrice} currency={v.currencyCode} />
            <button className="quiet" disabled={busy} onClick={() => pick(v, p.name)}>{t.saleAdd}</button></li>))}</ul>;
      })()}
      {units && <ul className="results">{units.list.length === 0 ? <li>{t.saleNone}</li> : units.list.map((u) => (
        <li key={u.id}><button className="quiet" onClick={() => { add(units.variant, `${units.name} ${u.imei ?? u.serialNumber ?? u.id.slice(0, 8)}`, u.id); setUnits(null); }}>
          <bdi dir="ltr">{u.imei ?? u.serialNumber ?? u.id.slice(0, 8)}</bdi></button></li>
      ))}</ul>}

      {lines.length === 0 && <p className="empty">{t.saleEmpty}</p>}
      {lines.map((l, n) => (
        <fieldset key={l.variantId + (l.productUnitId ?? '')}><legend>{l.label}</legend>
          <span><Money value={l.price} currency={l.currency} /></span>
          {!l.productUnitId && <label>{t.quantity}<input type="number" min={1} value={l.quantity} onChange={(e) => edit(n, { quantity: e.target.value })} /></label>}
          {discounts && <label>{t.saleDiscount}<input inputMode="decimal" value={l.discount} onChange={(e) => edit(n, { discount: e.target.value })} /></label>}
          <label>{t.saleDays}<input type="number" min={0} max={3650} value={l.days} onChange={(e) => edit(n, { days: e.target.value })} /></label>
          <button className="quiet" onClick={() => setLines(lines.filter((_, i) => i !== n))}>{t.saleRemove}</button>
        </fieldset>
      ))}

      </div>
      <aside className="summary" id="summary">
      <form method="post" onSubmit={(e) => { const q = fields(e).q; run(async () => { setCustomers(await api<Customer[]>('GET', `/customers?q=${encodeURIComponent(q)}`)); setCustomerId(''); }); }}>
        <label>{t.saleCustomer}<input name="q" required maxLength={100} /></label>
        <button className="quiet" disabled={busy}>{t.find}</button>
      </form>
      <select aria-label={t.saleCustomer} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
        <option value="">—</option>
        {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName} {c.phoneNormalized}</option>)}
      </select>
      <label>{t.currency}<select value={currencyCode} onChange={(e) => setCurrency(e.target.value as Currency)}>
        <option value="YER">{t.YER}</option><option value="USD">{t.USD}</option></select></label>
      {discounts && <label>{t.saleOrderDiscount}<input inputMode="decimal" value={orderDiscount} onChange={(e) => setOrderDiscount(e.target.value)} /></label>}
      <button disabled={busy || !lines.length} className={total === null ? undefined : 'quiet'} onClick={quote}>{t.saleQuote}</button>

      {total !== null && (
        <form method="post" key={total + currencyCode} onSubmit={(e) => {
          const f = fields(e);
          const paidBy = customerId ? method : 'CASH';
          const payment = { method: paidBy, currencyCode, amount: f.amount,
            // Aden is UTC+3 all year.
            ...(paidBy === 'BANK_TRANSFER' && { transfer: { bankAccountId: f.bankAccountId, transactionReference: f.reference,
              transferredAt: `${f.transferredAt}:00+03:00` } }) };
          const body = { ...cart(), payments: Number(f.amount) === 0 ? [] : [payment] };
          run(async () => {
            const sale = await api<{ id: string }>('POST', '/sales', body, keyFor(body));
            router.push(`/admin/sales/${sale.id}`);
          });
        }}>
          <p className="total">{t.total} <strong><Money value={total} currency={currencyCode} /></strong></p>
          <label>{t.method}<select value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
            <option value="CASH">{t.CASH}</option>{customerId && <option value="BANK_TRANSFER">{t.BANK_TRANSFER}</option>}</select></label>
          <label>{t.salePaid}<input name="amount" inputMode="decimal" required defaultValue={total} readOnly={!customerId} /></label>
          {method === 'BANK_TRANSFER' && customerId && <>
            <label>{t.bankAccount}<select name="bankAccountId" required>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.bankName} {a.accountNumber}</option>)}</select></label>
            <label>{t.reference}<input name="reference" required maxLength={64} /></label>
            <label>{t.transferTime}<input name="transferredAt" type="datetime-local" required /></label>
          </>}
          <button disabled={busy}>{t.saleConfirm}</button>
        </form>
      )}
      </aside>
      <a className="paybar" href="#summary">{t.total}: {total === null ? '—' : <Money value={total} currency={currencyCode} />}</a>
      </div>
    </>
  );
}
