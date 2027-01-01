'use client';
import { FormEvent, useState } from 'react';
import { api } from '../../lib/api';
import { errorText, useUi } from '../../lib/ui';

export default function ChangePassword() {
  const { t } = useUi();
  const [message, setMessage] = useState({ text: '', error: false });
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    try {
      await api('POST', '/auth/change-password', Object.fromEntries(new FormData(form)));
      form.reset();
      setMessage({ text: t.saved, error: false });
    } catch (err) { setMessage({ text: errorText(err, t.failed), error: true }); }
  }
  return (
    <form className="narrow" method="post" onSubmit={submit}>
      <h1>{t.changePassword}</h1>
      <label>{t.current}<input name="currentPassword" type="password" autoComplete="current-password" required /></label>
      <label>{t.next}<input name="newPassword" type="password" autoComplete="new-password" minLength={8} required /></label>
      {message.text && <p className={message.error ? 'error' : ''} role="status">{message.text}</p>}
      <button>{t.save}</button>
    </form>
  );
}
