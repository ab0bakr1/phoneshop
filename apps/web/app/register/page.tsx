'use client';
import { FormEvent, useState } from 'react';
import { api } from '../../lib/api';
import { useShop } from '../../lib/shop';
import { errorText } from '../../lib/ui';

export default function Register() {
  const { s, t, locale } = useShop();
  const [otp, setOtp] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function send(form: HTMLFormElement, skipVerification = false) {
    const f = Object.fromEntries(new FormData(form)) as Record<string, string>;
    setBusy(true); setError('');
    try {
      const { code, ...input } = f;
      const r = await api<{ otpRequired: boolean }>('POST', '/shop/register',
        { ...input, language: locale, ...(skipVerification ? { skipVerification } : code && { code }) });
      if (r.otpRequired) setOtp(true);
      else {
        await api('POST', '/auth/login', { phone: f.phone, password: f.password, clientType: 'WEB' });
        location.assign('/account');
        return;
      }
    } catch (e) { setError(errorText(e, t.failed)); }
    setBusy(false);
  }
  return (
    <form className="narrow" method="post" onSubmit={(e: FormEvent<HTMLFormElement>) => { e.preventDefault(); void send(e.currentTarget); }}>
      <h1>{s.register}</h1>
      <label>{s.name}<input name="fullName" required maxLength={100} autoComplete="name" /></label>
      <label>{s.phone}<input name="phone" type="tel" dir="ltr" required autoComplete="username" readOnly={otp} /></label>
      <label>{s.password}<input name="password" type="password" minLength={8} maxLength={128} required autoComplete="new-password" /></label>
      {otp && <label>{s.code}<input name="code" inputMode="numeric" dir="ltr" pattern="\d{6}" autoComplete="one-time-code" /></label>}
      {error && <p className="error" role="alert">{error}</p>}
      <button disabled={busy}>{s.register}</button>
      {otp && <button type="button" className="quiet" disabled={busy} onClick={(e) => send(e.currentTarget.form!, true)}>{s.skip}</button>}
    </form>
  );
}
