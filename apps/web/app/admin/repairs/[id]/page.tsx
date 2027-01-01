'use client';
import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { formatShopDateTime, RepairStatus } from '@phoneshop/shared';
import { api } from '../../../../lib/api';
import { Currency, fields, Money, ReasonAction } from '../../../../lib/billing';
import { formBody, useSave } from '../../../../lib/catalog';
import { Attachments } from '../../../../lib/finance';
import { usePermissions } from '../../../../lib/purchases';
import { Job, SoftwareJobs } from '../../../../lib/software-jobs';
import { useUi } from '../../../../lib/ui';
import { estimateTone, repairSteps, statusTone } from '../../../../lib/repair-view';

import { ReceiveDevice } from '../../../../lib/staff-shop';
interface Ticket {
  id: string; ticketNumber: string; status: RepairStatus; nextStatuses: RepairStatus[]; relatedTicketId: string | null;
  customerNameSnapshot: string; contactPhoneSnapshot: string; deviceBrand: string; deviceModel: string; imei: string | null;
  problemDescription: string; conditionOnIntake: string | null; accessoriesReceived: string | null; closeReason: string | null; receivedAt: string | null;
  diagnoses: { id: string; diagnosis: string; createdAt: string }[];
  estimates: { id: string; version: number; status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED'; expired: boolean; closesAs: 'REJECTED' | 'UNREPAIRABLE' | 'CANCELLED' | null;
    currencyCode: Currency; totalAmount: string; validUntil: string; items: { id: string; description: string; quantity: number; unitPrice: string; discountAmount: string }[] }[];
  invoices: { id: string; invoiceNumber: string; status: 'ISSUED' | 'CANCELLED'; currencyCode: Currency; totalAmount: string; remainingAmount: string }[];
  parts: { id: string; name: string; sku: string; quantity: number; returnedAt: string | null; unitCostYER?: string | null }[];
  jobs: Job[];
  tests: { id: string; testName: string; result: 'PASS' | 'FAIL' }[];
  handover: { personName: string; handedAt: string } | null;
  warranty: { endsAt: string; terms: string; exclusions: string } | null;
}
type Line = { itemType: 'SERVICE' | 'PART'; serviceId: string; description: string; quantity: string; unitPrice: string; discountAmount: string };
const emptyLine: Line = { itemType: 'SERVICE', serviceId: '', description: '', quantity: '1', unitPrice: '', discountAmount: '' };

export default function RepairPage() {
  const { t, locale } = useUi();
  const { id } = useParams<{ id: string }>();
  const permissions = usePermissions();
  const can = (p: string) => permissions.includes(p);
  const canWork = can('repairs.work'), canEstimate = can('repairs.estimate');
  const [row, setRow] = useState<Ticket | null>(null);
  const [services, setServices] = useState<{ id: string; nameAr: string; nameEn: string; isActive: boolean; serviceType: string }[]>([]);
  const [parts, setParts] = useState<{ id: string; sku: string; name: string }[]>([]);
  const [lines, setLines] = useState<Line[]>([emptyLine]);
  const load = useCallback(async () => {
    setRow(await api<Ticket>('GET', `/repairs/${id}`));
    if (canEstimate || canWork) setServices(await api('GET', '/services'));
    if (canWork) setParts(await api('GET', '/repairs/spare-parts'));
  }, [id, canEstimate, canWork]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  if (!row) return error ? <p className="error" role="alert">{error}</p> : <p>{t.loading}</p>;

  const post = (path: string, body: object) => save('POST', `/repairs/${id}${path}`, body);
  const when = (v: string) => formatShopDateTime(new Date(v), locale);
  const next = (s: RepairStatus) => row.nextStatuses.includes(s);
  const closed = ['REJECTED', 'UNREPAIRABLE', 'CANCELLED'].includes(row.status);
  const canQuote = row.status === 'AWAITING_APPROVAL' || next('AWAITING_APPROVAL');
  const latest = row.estimates[0];
  const setLine = (i: number, change: Partial<Line>) => setLines(lines.map((l, n) => (n === i ? { ...l, ...change } : l)));
  const move = (to: 'IN_REPAIR' | 'TESTING' | 'READY', label: string) =>
    canWork && next(to) && <button disabled={busy} onClick={() => post('/move', { to })}>{label}</button>;

  return (
    <>
      <h1><bdi dir="ltr">{row.ticketNumber}</bdi> <span className="badge" data-tone={statusTone(row.status)}>{t[`rs_${row.status}`]}</span></h1>
      {!closed && <ol className="steps">{repairSteps(row.status).map((s) => (
        <li key={s.status} data-done={s.done || undefined} aria-current={s.current ? 'step' : undefined}>{t[`rs_${s.status}`]}</li>))}</ol>}
      {error && <p className="error" role="alert">{error}</p>}
      {row.status === 'REQUESTED' && can('repairs.intake') && <ReceiveDevice path={`/repairs/${id}`} done={load} />}
      <section className="panel">
      <p><strong>{row.customerNameSnapshot}</strong> <bdi dir="ltr">{row.contactPhoneSnapshot}</bdi></p>
      <p><bdi>{row.deviceBrand} {row.deviceModel}</bdi> {row.imei && <bdi dir="ltr">{row.imei}</bdi>}</p>
      <p>{t.problem}: {row.problemDescription}</p>
      <p>{t.intakeCondition}: {row.conditionOnIntake}</p>
      <p>{t.accessories}: {row.accessoriesReceived}</p>
      {row.relatedTicketId && <p><a href={`/admin/repairs/${row.relatedTicketId}`}>{t.warrantyRework}</a></p>}
      {row.closeReason && <p>{t.reason}: {row.closeReason}</p>}
      <Attachments owner="REPAIR_TICKET" id={id} canUpload={can('repairs.intake')} />
      </section>
      <div className="row actions">
        {canWork && !closed && row.status !== 'DELIVERED' && <button className="quiet" disabled={busy} onClick={() => post('/assign', {})}>{t.takeTicket}</button>}
        {row.status === 'APPROVED' && move('IN_REPAIR', t.startRepair)}
        {row.status === 'TESTING' && move('IN_REPAIR', t.startRepair)}
        {move('TESTING', t.startTesting)}
        {move('READY', t.markReady)}
      </div>

      <section className="panel">
      <h2>{t.diagnosis}</h2>
      {row.diagnoses.map((d) => <p key={d.id}>{d.diagnosis} <small>{when(d.createdAt)}</small></p>)}
      {canWork && ['RECEIVED', 'DIAGNOSING', 'IN_REPAIR', 'TESTING'].includes(row.status) && (
        <form method="post" onSubmit={(e) => post('/diagnoses', { diagnosis: fields(e).diagnosis })}>
          <label>{t.diagnosis}<input name="diagnosis" required minLength={3} maxLength={2000} /></label>
          <button disabled={busy}>{t.addDiagnosis}</button>
        </form>
      )}

      </section>
      <section className="panel">
      <h2>{t.estimates}</h2>
      {row.estimates.map((e) => (
        <div key={e.id} className="rate">
          <p>#{e.version} <span className="badge" data-tone={estimateTone(e.status)}>{t[`es_${e.status}`]}</span>{' '}
            {e.expired && <span className="badge" data-tone="danger">{t.expired}</span>} {e.closesAs && t[`fee${e.closesAs}`]}</p>
          <ul>{e.items.map((i) => <li key={i.id}>{i.description}: <bdi dir="ltr">{i.quantity} × {i.unitPrice}{i.discountAmount !== '0' && ` − ${i.discountAmount}`}</bdi></li>)}</ul>
          <p>{t.total}: <Money value={e.totalAmount} currency={e.currencyCode} /> ، {t.validUntil} {when(e.validUntil)}</p>
        </div>
      ))}
      {can('repairs.record_approval') && row.status === 'AWAITING_APPROVAL' && latest?.status === 'PENDING' && !latest.expired && (
        <form method="post" onSubmit={(e) => post('/approve', { estimateId: latest.id, ...formBody(e) })}>
          <label>{t.approvalChannel}<select name="approvalChannel">
            <option value="IN_STORE">{t.IN_STORE}</option><option value="PHONE">{t.PHONE_CALL}</option><option value="WHATSAPP">{t.WHATSAPP}</option>
          </select></label>
          <label>{t.evidence}<input name="evidenceReference" maxLength={300} /></label>
          <button disabled={busy}>{t.recordApproval} #{latest.version}</button>
        </form>
      )}
      {canEstimate && canQuote && (
        <details><summary>{t.newEstimate}</summary>
          <form method="post" onSubmit={async (e) => { const f = fields(e);
            if (await post('/estimates', { currencyCode: f.currencyCode, validUntil: `${f.validUntil}T23:59:59+03:00`, ...(f.closesAs && { closesAs: f.closesAs }),
              items: lines.map((l) => ({ itemType: l.itemType, description: l.description, quantity: Number(l.quantity), unitPrice: l.unitPrice,
                ...(l.serviceId && { serviceId: l.serviceId }), ...(l.discountAmount && { discountAmount: l.discountAmount }) })) })) setLines([emptyLine]); }}>
            <label>{t.closesAs}<select name="closesAs"><option value="">{t.normalQuote}</option>
              {(['REJECTED', 'UNREPAIRABLE', 'CANCELLED'] as const).map((s) => <option key={s} value={s}>{t[`fee${s}`]}</option>)}</select></label>
            <label>{t.currency}<select name="currencyCode"><option value="YER">{t.YER}</option><option value="USD">{t.USD}</option></select></label>
            <label>{t.validUntil}<input type="date" name="validUntil" required /></label>
            {lines.map((l, i) => (
              <fieldset key={i}>
                <select aria-label={t.item} value={l.itemType} onChange={(e) => setLine(i, { itemType: e.target.value as Line['itemType'], serviceId: '' })}>
                  <option value="SERVICE">{t.SERVICE}</option><option value="PART">{t.PART}</option></select>
                {l.itemType === 'SERVICE' && <select aria-label={t.services} value={l.serviceId} onChange={(e) => {
                  const s = services.find((x) => x.id === e.target.value);
                  setLine(i, { serviceId: e.target.value, ...(s && { description: locale === 'ar' ? s.nameAr : s.nameEn }) }); }}>
                  <option value="">{t.choose}</option>
                  {services.filter((s) => s.isActive).map((s) => <option key={s.id} value={s.id}>{locale === 'ar' ? s.nameAr : s.nameEn}</option>)}
                </select>}
                <label>{t.details}<input value={l.description} required maxLength={300} onChange={(e) => setLine(i, { description: e.target.value })} /></label>
                <label>{t.quantity}<input value={l.quantity} required type="number" min={1} onChange={(e) => setLine(i, { quantity: e.target.value })} /></label>
                <label>{t.unitPrice}<input value={l.unitPrice} required inputMode="decimal" dir="ltr" onChange={(e) => setLine(i, { unitPrice: e.target.value })} /></label>
                {can('discounts.grant') && <label>{t.lineDiscount}<input value={l.discountAmount} inputMode="decimal" dir="ltr" onChange={(e) => setLine(i, { discountAmount: e.target.value })} /></label>}
                {lines.length > 1 && <button type="button" className="quiet" onClick={() => setLines(lines.filter((_, n) => n !== i))}>{t.remove}</button>}
              </fieldset>
            ))}
            <button type="button" className="quiet" onClick={() => setLines([...lines, emptyLine])}>{t.addItem}</button>
            <button disabled={busy}>{t.newEstimate}</button>
          </form>
        </details>
      )}
      {row.invoices.map((i) => (
        <p key={i.id}>{can('invoices.view') ? <a href={`/admin/invoices/${i.id}`}><bdi dir="ltr">{i.invoiceNumber}</bdi></a> : <bdi dir="ltr">{i.invoiceNumber}</bdi>}
          {' '}<span className="badge" data-tone={i.status === 'CANCELLED' ? 'danger' : undefined}>{t[i.status]}</span> <Money value={i.totalAmount} currency={i.currencyCode} />
          {i.status === 'ISSUED' && <> ، {t.remaining} <Money value={i.remainingAmount} currency={i.currencyCode} /></>}</p>
      ))}

      </section>
      <section className="panel">
      <h2>{t.spareParts}</h2>
      {row.parts.map((p) => (
        <div key={p.id}>
          <p>{p.name} <bdi dir="ltr">{p.sku} × {p.quantity}</bdi> {p.unitCostYER && <>{t.unitCost}: <bdi dir="ltr">{p.unitCostYER}</bdi></>} {p.returnedAt && <span className="badge">{t.partReturned}</span>}</p>
          {canWork && !p.returnedAt && !row.handover && row.status !== 'DELIVERED' &&
            <ReasonAction label={t.returnPartLabel} busy={busy} onConfirm={(reason) => post(`/parts/${p.id}/return`, { reason })} />}
        </div>
      ))}
      {canWork && ['IN_REPAIR', 'TESTING'].includes(row.status) && (
        <form method="post" onSubmit={(e) => { const f = fields(e); post('/parts', { variantId: f.variantId, quantity: Number(f.quantity) }); }}>
          <label>{t.PART}<select name="variantId" required>{parts.map((p) => <option key={p.id} value={p.id}>{p.name} {p.sku}</option>)}</select></label>
          <label>{t.quantity}<input name="quantity" type="number" min={1} defaultValue={1} required /></label>
          <button disabled={busy}>{t.usePart}</button>
        </form>
      )}

      </section>
      <SoftwareJobs jobs={row.jobs} services={services} post={post} busy={busy} canWork={canWork} canConsent={can('repairs.record_approval')}
        working={['IN_REPAIR', 'TESTING'].includes(row.status)} open={!closed && row.status !== 'DELIVERED'} />

      {row.tests.map((x) => <p key={x.id}>{x.testName}: <span className="badge" data-tone={x.result === 'PASS' ? 'success' : 'danger'}>{t[x.result]}</span></p>)}
      {canWork && row.status === 'TESTING' && (
        <form method="post" onSubmit={(e) => post('/tests', formBody(e))}>
          <label>{t.testName}<input name="testName" required maxLength={100} /></label>
          <label>{t.result}<select name="result"><option value="PASS">{t.PASS}</option><option value="FAIL">{t.FAIL}</option></select></label>
          <button disabled={busy}>{t.addTest}</button>
        </form>
      )}

      {(['REJECTED', 'UNREPAIRABLE', 'CANCELLED'] as const)
        .filter((s) => next(s) && can({ REJECTED: 'repairs.record_approval', CANCELLED: 'repairs.intake', UNREPAIRABLE: 'repairs.work' }[s]))
        .map((s) => <ReasonAction key={s} label={`${t.closeTicket}: ${t[`rs_${s}`]}`} busy={busy} onConfirm={(reason) => post('/close', { status: s, reason })} />)}

      {can('repairs.intake') && !row.handover && (row.status === 'READY' || (closed && row.receivedAt)) && (
        <form method="post" onSubmit={(e) => { const { warrantyDays, ...f } = formBody(e) as Record<string, string>;
          post('/handover', { ...f, ...(warrantyDays && { warrantyDays: Number(warrantyDays) }) }); }}>
          <label>{t.receiver}<input name="personName" required maxLength={100} defaultValue={row.customerNameSnapshot} /></label>
          {row.status === 'READY' && !row.relatedTicketId && <label>{t.warrantyDaysOpt}<input name="warrantyDays" type="number" min={0} max={3650} /></label>}
          {can('repairs.deliver_unpaid') && <label>{t.unpaidReason}<input name="unpaidReason" minLength={3} maxLength={300} /></label>}
          <button disabled={busy}>{t.handover}</button>
        </form>
      )}
      {row.handover && <p>{t.handedTo} {row.handover.personName}، {when(row.handover.handedAt)}</p>}
      {row.warranty && <p>{t.saleWarranty} {t.saleUntil} {when(row.warranty.endsAt)}. {row.warranty.terms} {row.warranty.exclusions}</p>}
    </>
  );
}
