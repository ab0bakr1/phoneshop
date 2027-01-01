'use client';
import { JOB_TYPES, JobType, needsConsent } from '@phoneshop/shared';
import { formBody } from './catalog';
import { useUi } from './ui';

export interface Job { id: string; serviceType: JobType; description: string; status: 'PENDING' | 'DONE' | 'FAILED'; consentReference: string | null }

/** SRS 8.6: the software work of a request or a repair ticket. */
export function SoftwareJobs({ jobs, services, post, busy, working, open, canWork, canConsent }: {
  jobs: Job[]; services: { id: string; nameAr: string; nameEn: string; isActive: boolean; serviceType: string }[];
  post: (path: string, body: object) => unknown; busy: boolean; working: boolean; open: boolean; canWork: boolean; canConsent: boolean;
}) {
  const { t, locale } = useUi();
  return (
    <>
      <h2>{t.softwareJobs}</h2>
      {jobs.map((j) => (
        <div key={j.id} className="rate">
          <p>{t[`job_${j.serviceType}`]}: {j.description} ({t[`js_${j.status}`]})</p>
          {j.consentReference && <p>{t.consent}: {j.consentReference}</p>}
          {j.status === 'PENDING' && !j.consentReference && needsConsent(j.serviceType) && open && canConsent && (
            <form method="post" onSubmit={(e) => post(`/jobs/${j.id}/consent`, formBody(e))}>
              <label>{t.consentReference}<input name="consentReference" required minLength={3} maxLength={300} /></label>
              <button disabled={busy}>{t.recordConsent}</button>
            </form>
          )}
          {j.status === 'PENDING' && working && canWork && (
            <div className="row">
              <button disabled={busy || (needsConsent(j.serviceType) && !j.consentReference)} onClick={() => post(`/jobs/${j.id}/complete`, { status: 'DONE' })}>{t.jobDone}</button>
              <button className="quiet" disabled={busy} onClick={() => post(`/jobs/${j.id}/complete`, { status: 'FAILED' })}>{t.jobFailed}</button>
            </div>
          )}
        </div>
      ))}
      {working && canWork && (
        <form method="post" onSubmit={(e) => post('/jobs', formBody(e))}>
          <label>{t.jobType}<select name="serviceType">{JOB_TYPES.map((x) => <option key={x} value={x}>{t[`job_${x}`]}</option>)}</select></label>
          {services.length > 0 && <label>{t.services}<select name="serviceId"><option value="">{t.choose}</option>
            {services.filter((s) => s.isActive && s.serviceType === 'SOFTWARE').map((s) => <option key={s.id} value={s.id}>{locale === 'ar' ? s.nameAr : s.nameEn}</option>)}</select></label>}
          <label>{t.details}<input name="description" required maxLength={300} /></label>
          <label>{t.consentReference}<input name="consentReference" minLength={3} maxLength={300} /></label>
          <button disabled={busy}>{t.addJob}</button>
        </form>
      )}
    </>
  );
}
