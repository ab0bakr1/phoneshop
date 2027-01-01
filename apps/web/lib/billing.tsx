'use client';
import { FormEvent } from 'react';
import { useUi } from './ui';

export type Currency = 'YER' | 'USD';
export const Money = ({ value, currency }: { value: string; currency: Currency }) => {
  const { t } = useUi();
  return <><bdi dir="ltr">{value}</bdi> {t[currency]}</>;
};
export const fields = (e: FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  return Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
};

/** An action that the server only accepts with a written reason. */
export function ReasonAction({ label, busy, onConfirm }: { label: string; busy: boolean; onConfirm: (reason: string) => void }) {
  const { t } = useUi();
  return (
    <details><summary>{label}</summary>
      <form method="post" onSubmit={(e) => onConfirm(fields(e).reason)}>
        <label>{t.reason}<input name="reason" required minLength={3} maxLength={300} /></label>
        <button disabled={busy}>{label}</button>
      </form>
    </details>
  );
}
