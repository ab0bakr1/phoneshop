'use client';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { APPROVAL_CHANNELS, formatShopDateTime } from '@phoneshop/shared';
import { api } from '../../../../lib/api';
import { Currency, fields, Money, ReasonAction } from '../../../../lib/billing';
import { useSave } from '../../../../lib/catalog';
import { Attachments } from '../../../../lib/finance';
import { usePermissions } from '../../../../lib/purchases';
import { useUi } from '../../../../lib/ui';

interface Detail {
  status: string; customerNameSnapshot: string; contactPhoneSnapshot: string; deviceDescription: string;
  sellerIdType: 'NATIONAL_ID' | 'PASSPORT' | 'OTHER'; sellerIdNumber: string;
  inspection: null | { imei: string | null; serialNumber: string | null; condition: string; ownershipCheck: 'PASSED' | 'FAILED' };
  activeWarranties: { id: string; endsAt: string }[];
  offers: { id: string; version: number; amount: string; currencyCode: Currency; validUntil: string; status: string }[];
  transaction: null | { agreedAmount: string; paidAmount: string; remainingAmount: string; currencyCode: Currency };
}
const CHANNEL = { IN_STORE: 'IN_STORE', PHONE: 'PHONE_CALL', WHATSAPP: 'WHATSAPP' } as const;

export default function BuybackDetail() {
  const { id } = useParams<{ id: string }>();
  const { t, locale } = useUi();
  const canReverse = usePermissions().includes('finance.reverse');
  const [d, setD] = useState<Detail | null>(null);
  const [variants, setVariants] = useState<{ id: string; sku: string; name: string }[]>([]);
  const load = useCallback(async () => {
    setD(await api<Detail>('GET', `/buyback/${id}`));
    setVariants(await api('GET', '/buyback/variants'));
  }, [id]);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  if (!d) return <p>{error || t.loading}</p>;

  const open = ['OPEN', 'INSPECTED', 'OFFERED'].includes(d.status);
  const latest = d.offers[0];
  const when = (v: string) => formatShopDateTime(new Date(v), locale);
  return (
    <>
      <h1>{d.deviceDescription} — {t[`bs_${d.status}` as 'bs_OPEN']}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      <p>{d.customerNameSnapshot} <bdi dir="ltr">{d.contactPhoneSnapshot}</bdi></p>
      <p>{d.sellerIdType === 'OTHER' ? t.OTHER_ID : t[d.sellerIdType]}: <bdi dir="ltr">{d.sellerIdNumber}</bdi></p>
      <p>{t.bbIdPhoto}</p><Attachments owner="BUYBACK_REQUEST" id={id} canUpload={open} />
      {d.activeWarranties.map((w) => <p key={w.id} className="error">{t.bbWarrantyWarn} {when(w.endsAt)}</p>)}
      {d.inspection && <p><bdi dir="ltr">{d.inspection.imei ?? d.inspection.serialNumber}</bdi> — {d.inspection.condition} —{' '}
        {d.inspection.ownershipCheck === 'FAILED' ? t.FAIL : t.PASS}</p>}

      {open && <details><summary>{t.bbInspect}</summary>
        <form method="post" onSubmit={(e) => { const f = fields(e);
          save('POST', `/buyback/${id}/inspections`, { variantId: f.variantId, imei: f.imei || undefined,
            serialNumber: f.serial || undefined, condition: f.condition, ownershipCheck: f.ownership, notes: f.notes || undefined }); }}>
          <label>{t.bbVariant}<select name="variantId" required>
            {variants.map((v) => <option key={v.id} value={v.id}>{v.name} {v.sku}</option>)}</select></label>
          <p>{t.bbNeedId}</p>
          <label>IMEI<input name="imei" pattern="\d{14,16}" dir="ltr" /></label>
          <label>{t.bbSerial}<input name="serial" maxLength={64} dir="ltr" /></label>
          <label>{t.bbCondition}<textarea name="condition" required maxLength={1000} /></label>
          <label>{t.bbOwnership}<select name="ownership" required defaultValue="">
            <option value="" disabled /><option value="PASSED">{t.PASS}</option><option value="FAILED">{t.FAIL}</option></select></label>
          <label>{t.bbNotes}<input name="notes" maxLength={1000} /></label>
          <button disabled={busy}>{t.save}</button>
        </form>
      </details>}

      {d.offers.length > 0 && <><h2>{t.bbOffers}</h2><ul>{d.offers.map((o) => <li key={o.id}>
        <Money value={o.amount} currency={o.currencyCode} /> — {t[`bo_${o.status}` as 'bo_PENDING']} — {t.validUntil} {when(o.validUntil)}
      </li>)}</ul></>}
      {d.inspection?.ownershipCheck === 'PASSED' && ['INSPECTED', 'OFFERED'].includes(d.status) && <details><summary>{t.bbOffer}</summary>
        <form method="post" onSubmit={(e) => { const f = fields(e);
          save('POST', `/buyback/${id}/offers`, { amount: f.amount, currencyCode: f.currency, validUntil: new Date(f.until).toISOString() }); }}>
          <label>{t.amount}<input name="amount" inputMode="decimal" dir="ltr" required /></label>
          <label>{t.bbOffer}<select name="currency"><option value="YER">{t.YER}</option><option value="USD">{t.USD}</option></select></label>
          <label>{t.validUntil}<input name="until" type="datetime-local" required /></label>
          <button disabled={busy}>{t.save}</button>
        </form>
      </details>}
      {d.status === 'OFFERED' && latest?.status === 'PENDING' && <form method="post" onSubmit={(e) => {
        const accept = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'yes';
        const f = fields(e);
        save('POST', `/buyback/${id}/offers/${latest.id}/respond`, { accept, approvalChannel: f.channel, evidenceReference: f.evidence || undefined }); }}>
        <label>{t.approvalChannel}<select name="channel">
          {APPROVAL_CHANNELS.map((c) => <option key={c} value={c}>{t[CHANNEL[c]]}</option>)}</select></label>
        <label>{t.evidence}<input name="evidence" maxLength={300} /></label>
        <button disabled={busy} value="yes">{t.bbAccept}</button>
        <button disabled={busy} value="no" className="quiet">{t.bbDecline}</button>
      </form>}
      {d.status === 'OFFERED' && latest?.status === 'ACCEPTED' &&
        <button disabled={busy} onClick={() => save('POST', `/buyback/${id}/complete`, {})}>{t.bbComplete}</button>}

      {d.transaction && <p>{t.bbAgreed}: <Money value={d.transaction.agreedAmount} currency={d.transaction.currencyCode} /> — {t.bbPaid}:{' '}
        <bdi dir="ltr">{d.transaction.paidAmount}</bdi> — {t.bbRemaining}: <bdi dir="ltr">{d.transaction.remainingAmount}</bdi></p>}
      {open && (['REJECTED', 'CANCELLED'] as const).map((status) => <ReasonAction key={status} busy={busy}
        label={`${t.bbClose}: ${t[`bs_${status}`]}`} onConfirm={(reason) => save('POST', `/buyback/${id}/close`, { status, reason })} />)}
      {d.status === 'COMPLETED' && canReverse && <ReasonAction label={t.bbReverse} busy={busy}
        onConfirm={(reason) => save('POST', `/buyback/${id}/reverse`, { reason })} />}
    </>
  );
}
