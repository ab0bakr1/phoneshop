'use client';
import { useEffect, useState } from 'react';
import { westernNumber } from '@phoneshop/shared';
import { api } from './api';
import { useUi } from './ui';

export function usePermissions() {
  const [list, setList] = useState<string[]>([]);
  useEffect(() => { api<{ permissions: string[] }>('GET', '/auth/me').then((m) => setList(m.permissions)).catch(() => {}); }, []);
  return list;
}

export interface Supplier { id: string; name: string; phone: string | null; isActive: boolean }
export interface Line { variantId: string; label: string; quantity: string; unitCost: string }
export interface OrderBody { supplierId: string; currencyCode: string; supplierInvoiceNumber: string | null;
  items: { variantId: string; quantity: number; unitCost: string }[] }
interface Found { id: string; name: string; isActive: boolean;
  variants: { id: string; sku: string; color: string | null; storage: string | null; isActive: boolean }[] }

export function OrderForm({ initial, busy, onSave }: {
  initial?: { supplierId: string; currencyCode: string; supplierInvoiceNumber: string | null; lines: Line[] };
  busy: boolean; onSave: (body: OrderBody) => Promise<boolean>;
}) {
  const { t } = useUi();
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [supplierId, setSupplierId] = useState(initial?.supplierId ?? '');
  const [currencyCode, setCurrency] = useState(initial?.currencyCode ?? 'YER');
  const [invoice, setInvoice] = useState(initial?.supplierInvoiceNumber ?? '');
  const [lines, setLines] = useState<Line[]>(initial?.lines ?? []);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Found[]>([]);
  useEffect(() => { api<Supplier[]>('GET', '/suppliers').then(setSuppliers).catch(() => {}); }, []);
  useEffect(() => {
    let stale = false;
    if (!q.trim()) { setFound([]); return; }
    const timer = setTimeout(() => api<Found[]>('GET', `/products?q=${encodeURIComponent(q)}`)
      .then((r) => { if (!stale) setFound(r); }).catch(() => {}), 300);
    return () => { stale = true; clearTimeout(timer); };
  }, [q]);
  const set = (i: number, patch: Partial<Line>) => setLines(lines.map((l, n) => (n === i ? { ...l, ...patch } : l)));
  const options = found.filter((p) => p.isActive).flatMap((p) => p.variants.filter((v) => v.isActive && !lines.some((l) => l.variantId === v.id))
    .map((v) => ({ id: v.id, label: [p.name, v.color, v.storage, v.sku].filter(Boolean).join(' / ') })));

  return (
    <form method="post" onSubmit={async (e) => {
      e.preventDefault();
      const ok = await onSave({ supplierId, currencyCode, supplierInvoiceNumber: invoice.trim() || null,
        items: lines.map((l) => ({ variantId: l.variantId, quantity: Number(westernNumber(l.quantity)), unitCost: l.unitCost })) });
      if (ok && !initial) { setLines([]); setInvoice(''); }
    }}>
      <label>{t.supplier}<select value={supplierId} onChange={(e) => setSupplierId(e.target.value)} required>
        <option value="">—</option>
        {suppliers.filter((s) => s.isActive).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select></label>
      <label>{t.currency}<select value={currencyCode} onChange={(e) => setCurrency(e.target.value)}>
        <option value="YER">{t.YER}</option><option value="USD">{t.USD}</option>
      </select></label>
      <label>{t.invoiceNo}<input value={invoice} onChange={(e) => setInvoice(e.target.value)} maxLength={64} dir="ltr" /></label>
      <label>{t.searchProducts}<input type="search" value={q} onChange={(e) => setQ(e.target.value)} maxLength={100} /></label>
      {options.length > 0 && <div className="row">{options.slice(0, 10).map((o) => (
        <button type="button" className="quiet" key={o.id}
          onClick={() => { setLines([...lines, { variantId: o.id, label: o.label, quantity: '1', unitCost: '' }]); setQ(''); }}>
          {t.addLine}: {o.label}</button>
      ))}</div>}
      {lines.map((l, i) => (
        <fieldset key={l.variantId}>
          <legend><bdi>{l.label}</bdi></legend>
          <label>{t.quantity}<input type="number" min={1} max={100000} step={1} value={l.quantity} onChange={(e) => set(i, { quantity: e.target.value })} required /></label>
          <label>{t.unitCost}<input inputMode="decimal" dir="ltr" value={l.unitCost} onChange={(e) => set(i, { unitCost: e.target.value })} required /></label>
          <button type="button" className="quiet" onClick={() => setLines(lines.filter((_, n) => n !== i))}>{t.remove}</button>
        </fieldset>
      ))}
      <div className="row"><button disabled={busy || lines.length === 0}>{t.save}</button></div>
    </form>
  );
}
