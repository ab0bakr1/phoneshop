'use client';
import { usePathname } from 'next/navigation';
import { ReactNode, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { visibleNav } from './nav';
import { useUi } from './ui';

export function AdminShell({ children }: { children: ReactNode }) {
  const { t } = useUi();
  const path = usePathname();
  const menu = useRef<HTMLDetailsElement>(null);
  const [permissions, setPermissions] = useState<string[]>([]);
  useEffect(() => { api<{ permissions: string[]; mustChangePassword: boolean }>('GET', '/auth/me')
    .then((m) => (m.mustChangePassword ? location.replace('/change-password') : setPermissions(m.permissions))).catch(() => {}); }, []);
  // Open on wide screens; collapsed on phones, and again after each navigation.
  useEffect(() => {
    const wide = window.matchMedia('(min-width: 761px)');
    const sync = () => { if (menu.current) menu.current.open = wide.matches; };
    sync();
    wide.addEventListener('change', sync);
    return () => wide.removeEventListener('change', sync);
  }, [path]);
  const signOut = () => api('POST', '/auth/logout').then(() => location.assign('/admin/login'));
  return (
    <div className="shell">
      <nav className="sidebar">
        <details ref={menu} open>
          <summary>{t.menu}</summary>
          {visibleNav(permissions).map(({ group, items }) => (
            <section key={group}>
              <h2>{t[group]}</h2>
              {items.map(([href, label]) => <a key={href} href={href} aria-current={path === href || path.startsWith(`${href}/`) ? 'page' : undefined}>{t[label]}</a>)}
            </section>
          ))}
          <hr />
          <a href="/change-password">{t.changePassword}</a>
          <button className="quiet" onClick={signOut}>{t.signOut}</button>
        </details>
      </nav>
      <main>{children}</main>
    </div>
  );
}
