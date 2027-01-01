'use client';
import { FormEvent, useCallback, useEffect, useState } from 'react';
import { SettingKey, SETTINGS } from '@phoneshop/shared';
import { api, ApiError } from '../../../lib/api';
import { errorText, useUi } from '../../../lib/ui';

interface Setting { key: SettingKey; value: string }

export default function Settings() {
  const { t } = useUi();
  const [loaded, setLoaded] = useState<Setting[] | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const fail = useCallback((e: unknown) => {
    const key = e instanceof ApiError ? (e.details as { key?: SettingKey } | undefined)?.key : undefined;
    setError(errorText(e, t.failed) + (key ? `: ${t[key]}` : ''));
  }, [t]);
  const load = useCallback(async () => {
    const list = await api<Setting[]>('GET', '/settings');
    setLoaded(list); setValues(Object.fromEntries(list.map((s) => [s.key, s.value])));
  }, []);
  useEffect(() => { load().catch(fail); }, [load, fail]);

  // Only what this user changed is sent, so another admin's edits are not overwritten.
  const changes = Object.fromEntries((loaded ?? []).filter((s) => values[s.key] !== s.value).map((s) => [s.key, values[s.key]]));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(''); setSaved(false);
    try { await api('PUT', '/settings', changes); await load(); setSaved(true); } catch (err) { fail(err); }
    setBusy(false);
  }

  return (
    <>
      <h1>{t.settings}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {!loaded ? !error && <p>{t.loading}</p> : (
        <form method="post" onSubmit={submit}>
          <p>{t.settingsNote}</p>
          {loaded.map((s) => (
            <label key={s.key}>{t[s.key]}
              <input value={values[s.key] ?? ''} {...('text' in SETTINGS[s.key] ? { dir: 'auto' } : { inputMode: 'decimal' as const, dir: 'ltr', required: true })}
                onChange={(e) => { setValues({ ...values, [s.key]: e.target.value }); setSaved(false); }} />
            </label>
          ))}
          <div className="row"><button disabled={busy || Object.keys(changes).length === 0}>{t.save}</button>
            {saved && <span role="status">{t.saved}</span>}</div>
        </form>
      )}
    </>
  );
}
