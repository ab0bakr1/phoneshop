import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { colors, parseChoice, radius, resolveScheme, space } from '../src/theme';

const path = (p: string) => fileURLToPath(new URL(p, import.meta.url).href);
const read = (p: string) => readFileSync(path(p), 'utf8');
const css = read('../../web/app/globals.css');
const px = (prefix: string) => Object.fromEntries([...css.matchAll(new RegExp(`--${prefix}-(\\w+): (\\d+)px`, 'g'))].map((m) => [m[1], Number(m[2])]));

describe('theme', () => {
  it('matches the web tokens in both modes', () => {
    const found = [...css.matchAll(/--([\w-]+):\s*light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)/gi)];
    expect(colors.light).toEqual(Object.fromEntries(found.map((m) => [m[1], m[2]])));
    expect(colors.dark).toEqual(Object.fromEntries(found.map((m) => [m[1], m[3]])));
    expect(space).toEqual(px('space'));
    expect(radius).toEqual(px('radius'));
  });
  it('has no colours written outside theme.ts', () => {
    const dir = path('../src/');
    for (const file of readdirSync(dir).filter((f) => f !== 'theme.ts'))
      expect(read(`../src/${file}`), file).not.toMatch(/#[0-9a-f]{3,8}\b|\b(rgba?|hsla?)\(|color: '(?!transparent)[a-z]+'/i);
  });
  it('follows the device unless the user chose', () => {
    expect(resolveScheme('system', 'dark')).toBe('dark');
    expect(resolveScheme('system', null)).toBe('light');
    expect(resolveScheme('light', 'dark')).toBe('light');
    expect(parseChoice('junk')).toBe('system');
  });
});
