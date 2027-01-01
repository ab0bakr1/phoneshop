'use client';
import { useEffect, useState } from 'react';
import { api } from '../../../lib/api';
import { useSave } from '../../../lib/catalog';
import { useUi } from '../../../lib/ui';

type Balances = Record<'receivables' | 'supplierPayables' | 'buybackPayables' | 'pendingRefunds' | 'unallocatedCredit', { totals: Record<string, string> }>;
const titles = {
  receivables: ['مستحقات على العملاء', 'Customer receivables'], supplierPayables: ['مستحقات للموردين', 'Owed to suppliers'],
  unallocatedCredit: ['أرصدة عملاء غير مخصصة', 'Unallocated customer credit'], buybackPayables: ['مستحقات شراء الأجهزة', 'Owed for bought-back devices'], pendingRefunds: ['استردادات معلقة', 'Pending refunds'],
} as const;

export default function Reports() {
  const { t, locale } = useUi();
  const [data, setData] = useState<Balances | null>(null);
  const { fail, error } = useSave(async () => {});
  useEffect(() => { api<Balances>('GET', '/reports/balances').then(setData).catch(fail); }, [fail]);
  const lang = locale === 'ar' ? 0 : 1;
  const [profit, setProfit] = useState<Record<string, string> | null>(null);
  const labels: Record<string, [string, string]> = {
    revenue: ['الإيراد دون ضريبة', 'Revenue before tax'], returns: ['المرتجعات', 'Returns'], goodsCost: ['تكلفة البضاعة', 'Cost of goods'],
    partsCost: ['تكلفة القطع', 'Parts cost'], stockLoss: ['تالف المخزون', 'Stock loss'], expenses: ['المصروفات', 'Expenses'],
    profit: ['الربح التقديري', 'Estimated profit'], exchangeDifference: ['فرق الصرف (منفصل)', 'Exchange difference (separate)'],
  };
  return (
    <>
      <h1>{t.reports}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      <form onSubmit={(e) => {
        e.preventDefault();
        const query = new URLSearchParams(new FormData(e.currentTarget) as unknown as Record<string, string>);
        api<Record<string, string>>('GET', `/reports/profit?${query}`).then(setProfit).catch(fail);
      }}>
        <label>{['من', 'From'][lang]} <input type="date" name="from" required /></label>
        <label>{['إلى', 'To'][lang]} <input type="date" name="to" required /></label>
        <button>{['عرض الربح', 'Show profit'][lang]}</button>
      </form>
      {profit && Object.entries(labels).map(([k, l]) => <p key={k}>{l[lang]}: <bdi>{profit[k]} YER</bdi></p>)}
      {data && (Object.keys(titles) as (keyof Balances)[]).map((k) => (
        <section key={k}>
          <h2>{titles[k][lang]}</h2>
          {Object.entries(data[k].totals).map(([c, v]) => <p key={c}><bdi>{v} {c}</bdi></p>)}
          {!Object.keys(data[k].totals).length && <p>0</p>}
        </section>
      ))}
    </>
  );
}
