'use client';
import { useCallback, useState } from 'react';
import { api } from './api';
import { Currency, fields, ReasonAction } from './billing';
import { useSave } from './catalog';
import { useUi } from './ui';

interface Costs { baseCostYER: string | null; totalCostYER: string | null;
  entries: { id: string; type: 'PART' | 'EXTERNAL_SERVICE' | 'REVERSAL'; amountYER: string; reversed: boolean }[] }
interface Found { name: string; productType: string; variants: { id: string; sku: string }[] }
interface Expense { id: string; category: string; status: string; description: string; amount: string; loadedAmount: string; currencyCode: Currency }

export function DeviceCosts({ unitId, inStock, permissions }: { unitId: string; inStock: boolean; permissions: string[] }) {
  const { t } = useUi();
  const [costs, setCosts] = useState<Costs | null>(null);
  const [parts, setParts] = useState<{ id: string; label: string }[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const can = (p: string) => permissions.includes(p);
  const load = useCallback(async () => {
    setCosts(await api<Costs>('GET', `/product-units/${unitId}/costs`));
    if (permissions.includes('expenses.manage')) setExpenses((await api<Expense[]>('GET', '/expenses'))
      .filter((x) => x.status === 'RECORDED' && x.category === 'DEVICE_PREP' && Number(x.amount) > Number(x.loadedAmount)));
  }, [unitId, permissions]);
  const { save, fail, error, busy } = useSave(load);
  const search = (q: string) => api<Found[]>('GET', `/products?q=${encodeURIComponent(q)}`).then((r) => setParts(r
    .filter((p) => p.productType === 'SPARE_PART').flatMap((p) => p.variants.map((v) => ({ id: v.id, label: `${p.name} / ${v.sku}` }))))).catch(fail);

  return (
    <details onToggle={(e) => { if (e.currentTarget.open) load().catch(fail); }}>
      <summary>{t.deviceCost}</summary>
      {error && <p className="error" role="alert">{error}</p>}
      {costs && <p>{t.baseCost}: <bdi dir="ltr">{costs.baseCostYER}</bdi>، {t.totalCost}: <strong><bdi dir="ltr">{costs.totalCostYER}</bdi></strong></p>}
      {costs?.entries.map((c) => (
        <div className="row" key={c.id}>
          <span>{t[c.type]}: <bdi dir="ltr">{c.amountYER}</bdi> {c.reversed && `(${t.REVERSED})`}</span>
          {inStock && !c.reversed && c.type !== 'REVERSAL' && can(c.type === 'PART' ? 'cost.parts' : 'expenses.manage') &&
            <ReasonAction label={t.reverseEntry} busy={busy} onConfirm={(reason) => save('POST', `/cost-adjustments/${c.id}/reverse`, { reason })} />}
        </div>
      ))}
      {inStock && can('cost.parts') && <form method="post" onSubmit={(e) => { const f = fields(e);
        save('POST', `/product-units/${unitId}/costs/part`, { variantId: f.variantId, quantity: Number(f.quantity) }); }}>
        <label>{t.searchPart}<input type="search" maxLength={100} onChange={(e) => e.target.value.trim() && search(e.target.value)} /></label>
        <label>{t.SPARE_PART}<select name="variantId" required>{parts.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select></label>
        <label>{t.quantity}<input name="quantity" type="number" min={1} max={1000} step={1} defaultValue={1} required /></label>
        <button disabled={busy || !parts.length}>{t.addPart}</button>
      </form>}
      {inStock && can('expenses.manage') && expenses.length > 0 && <form method="post" onSubmit={(e) => { const f = fields(e);
        save('POST', `/product-units/${unitId}/costs/service`, { expenseId: f.expenseId, amount: f.amount }); }}>
        <label>{t.EXTERNAL_SERVICE}<select name="expenseId" required>{expenses.map((x) => <option key={x.id} value={x.id}>
          {x.description} ({x.amount} {t[x.currencyCode]})</option>)}</select></label>
        <label>{t.amount}<input name="amount" inputMode="decimal" dir="ltr" required /></label>
        <button disabled={busy}>{t.addService}</button>
      </form>}
    </details>
  );
}
