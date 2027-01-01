'use client';
import { useEffect, useState } from 'react';
import { useUi } from './ui';

type Theme = 'system' | 'light' | 'dark';

export function ThemeSelect() {
  const { t } = useUi();
  const [theme, setTheme] = useState<Theme>('system');
  useEffect(() => { setTheme((document.documentElement.dataset.theme as Theme | undefined) ?? 'system'); }, []);
  const choose = (value: Theme) => {
    setTheme(value);
    if (value === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = value;
    try { localStorage.setItem('theme', value); } catch {}
  };
  return (
    <select aria-label={t.theme} value={theme} onChange={(e) => choose(e.target.value as Theme)}>
      <option value="system">{t.themeSystem}</option>
      <option value="light">{t.themeLight}</option>
      <option value="dark">{t.themeDark}</option>
    </select>
  );
}
