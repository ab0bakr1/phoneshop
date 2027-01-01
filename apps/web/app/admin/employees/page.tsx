'use client';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../../lib/api';
import { errorText, useUi } from '../../../lib/ui';

interface Employee { id: string; fullName: string; phoneNormalized: string; isActive: boolean; roles: { role: { code: string } }[] }
interface Named { code: string; name: string }
type Panel = { kind: 'add' } | { kind: 'roles' | 'reset'; user: Employee } | null;

export default function Employees() {
  const { t } = useUi();
  const [page, setPage] = useState(1);
  const [users, setUsers] = useState<Employee[] | null>(null);
  const [roles, setRoles] = useState<Named[]>([]);
  const [branches, setBranches] = useState<{ id: string; name: string }[]>([]);
  const [panel, setPanel] = useState<Panel>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Same content resent after a network failure keeps its Idempotency-Key.
  const attempt = useRef({ content: '', key: '' });

  const roleName = (code: string) => (t as Record<string, string>)[code] ?? roles.find((r) => r.code === code)?.name ?? code;
  const load = useCallback(async () => setUsers(await api<Employee[]>('GET', `/users?page=${page}`)), [page]);
  const fail = useCallback((e: unknown) => setError(errorText(e, t.failed)), [t]);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  useEffect(() => {
    api<Named[]>('GET', '/roles').then(setRoles).catch(fail);
    api<{ id: string; name: string }[]>('GET', '/branches').then(setBranches).catch(fail);
  }, [fail]);

  async function act(work: () => Promise<unknown>) {
    setBusy(true); setError('');
    try { await work(); setPanel(null); await load(); } catch (e) { fail(e); }
    setBusy(false);
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const picked = data.getAll('roles') as string[];
    void act(() => {
      if (panel?.kind === 'roles') return api('PUT', `/users/${panel.user.id}/roles`, { roles: picked });
      if (panel?.kind === 'reset') return api('POST', `/users/${panel.user.id}/reset-password`, { temporaryPassword: data.get('temporaryPassword') });
      const body = { ...Object.fromEntries(data), roles: picked };
      const content = JSON.stringify(body);
      if (attempt.current.content !== content) attempt.current = { content, key: crypto.randomUUID() };
      return api('POST', '/users', body, { 'idempotency-key': attempt.current.key });
    });
  }

  const roleBoxes = (checked: string[]) => (
    <fieldset><legend>{t.roles}</legend>
      {roles.map((r) => (
        <label key={r.code}><input type="checkbox" name="roles" value={r.code} defaultChecked={checked.includes(r.code)} />{roleName(r.code)}</label>
      ))}
    </fieldset>
  );
  const tempPassword = <label>{t.temp}<input name="temporaryPassword" type="text" dir="ltr" autoComplete="off" minLength={8} required /></label>;

  return (
    <>
      <div className="row"><h1>{t.employees}</h1><button onClick={() => setPanel({ kind: 'add' })}>{t.add}</button></div>
      {error && <p className="error" role="alert">{error}</p>}
      {panel && (
        <form method="post" onSubmit={submit} key={panel.kind === 'add' ? 'add' : panel.kind + panel.user.id}>
          {panel.kind !== 'add' && <strong>{panel.user.fullName}</strong>}
          {panel.kind === 'add' && <>
            <label>{t.name}<input name="fullName" minLength={2} required /></label>
            <label>{t.phone}<input name="phone" type="tel" dir="ltr" required /></label>
            <label>{t.branch}<select name="branchId" required>{branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
          </>}
          {panel.kind === 'add' && roleBoxes([])}
          {panel.kind === 'roles' && roleBoxes(panel.user.roles.map((r) => r.role.code))}
          {panel.kind !== 'roles' && tempPassword}
          <div className="row">
            <button disabled={busy}>{t.save}</button>
            <button type="button" className="quiet" onClick={() => setPanel(null)}>{t.cancel}</button>
          </div>
        </form>
      )}
      {!users ? <p>{t.loading}</p> : users.length === 0 ? <p>{t.empty}</p> : (
        <div className="scroll"><table>
          <thead><tr><th>{t.name}</th><th>{t.phone}</th><th>{t.roles}</th><th>{t.status}</th><th /></tr></thead>
          <tbody>{users.map((u) => (
            <tr key={u.id}>
              <td>{u.fullName}</td>
              <td><bdi dir="ltr">{u.phoneNormalized}</bdi></td>
              <td>{u.roles.map((r) => roleName(r.role.code)).join('، ')}</td>
              <td>{u.isActive ? t.active : t.disabled}</td>
              <td><div className="row">
                <button className="quiet" disabled={busy} onClick={() => act(() => api('PATCH', `/users/${u.id}/active`, { isActive: !u.isActive }))}>{u.isActive ? t.disable : t.enable}</button>
                <button className="quiet" onClick={() => setPanel({ kind: 'roles', user: u })}>{t.editRoles}</button>
                <button className="quiet" onClick={() => setPanel({ kind: 'reset', user: u })}>{t.reset}</button>
              </div></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <div className="row">
        <button className="quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>{t.prev}</button>
        <button className="quiet" disabled={(users?.length ?? 0) < 50} onClick={() => setPage(page + 1)}>{t.more}</button>
      </div>
    </>
  );
}
