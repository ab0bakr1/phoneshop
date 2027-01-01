// Same names and values as section 1 of apps/web/app/globals.css; test/theme.spec.ts fails if they differ.
export const colors = {
  light: { bg: '#f3f5f6', surface: '#ffffff', text: '#14262e', 'text-muted': '#52666e', border: '#c9d6da',
    primary: '#0b6e75', 'on-primary': '#ffffff', success: '#1e7a46', warning: '#8a5700', danger: '#a3262a' },
  dark: { bg: '#0c171b', surface: '#122025', text: '#e4eef0', 'text-muted': '#9db3ba', border: '#2d444c',
    primary: '#5cc2c7', 'on-primary': '#06181b', success: '#6fd39a', warning: '#f0bc5e', danger: '#ff8f8f' },
};
export const space = { 1: 4, 2: 8, 3: 12, 4: 20, 5: 32 };
export const radius = { sm: 4, md: 8 };

export type ThemeChoice = 'system' | 'light' | 'dark';
export const themeChoices: ThemeChoice[] = ['system', 'light', 'dark'];
export const parseChoice = (v: string | null): ThemeChoice => (v === 'light' || v === 'dark' ? v : 'system');
export const resolveScheme = (choice: ThemeChoice, device: string | null | undefined) =>
  choice !== 'system' ? choice : device === 'dark' ? 'dark' : 'light';
