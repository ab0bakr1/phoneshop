'use client';
import { FormEvent, useState } from 'react';
import { api } from '../../../lib/api';
import { errorText, useUi } from '../../../lib/ui';

export default function Login() {
  const { t } = useUi();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.currentTarget));
    setBusy(true); setError('');
    try {
      await api('POST', '/auth/login', { ...data, clientType: 'WEB' });
      location.assign('/admin');
    } catch (err) { setError(errorText(err, t.failed)); setBusy(false); }
  }
  return (
    <form className="narrow" method="post" onSubmit={submit}>
      <h1>{t.signIn}</h1>
      <label>{t.phone}<input name="phone" type="tel" dir="ltr" autoComplete="username" required /></label>
      <label>{t.password}<input name="password" type="password" autoComplete="current-password" required /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <button disabled={busy}>{t.signIn}</button>
    </form>
  );
}
