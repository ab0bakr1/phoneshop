'use client';
import { useState } from 'react';
import { api } from '../../lib/api';
import { fields } from '../../lib/billing';
import { useShop } from '../../lib/shop';
import { errorText } from '../../lib/ui';

export default function Login() {
  const { s, t } = useShop();
  const [error, setError] = useState('');
  return (
    <form className="narrow" method="post" onSubmit={(e) => {
      api('POST', '/auth/login', { ...fields(e), clientType: 'WEB' }).then(() => location.assign('/account')).catch((err) => setError(errorText(err, t.failed)));
    }}>
      <h1>{s.login}</h1>
      <label>{s.phone}<input name="phone" type="tel" dir="ltr" autoComplete="username" required /></label>
      <label>{s.password}<input name="password" type="password" autoComplete="current-password" required /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <button>{s.login}</button>
      <a href="/register">{s.register}</a>
    </form>
  );
}
