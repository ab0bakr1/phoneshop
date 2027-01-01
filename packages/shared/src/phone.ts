/** Western digits, without separators. */
const cleanPhone = (input: string) => input
  .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
  .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
  .replace(/[\s\-().\u200e\u200f]/g, '');

/** Digits to look for in stored numbers when searching by part of a phone; null if the text is not a phone. */
export function phoneSearchDigits(input: string): string | null {
  const p = cleanPhone(input);
  if (!/^\+?\d{3,}$/.test(p)) return null;
  return p.replace(/^(\+|00)/, '').replace(/^0/, '');
}

/** SRS 14.1 — E.164, default country +967. Returns null when invalid. */
export function normalizePhone(input: string): string | null {
  let p = cleanPhone(input);
  if (p.startsWith('00')) p = '+' + p.slice(2);
  else if (!p.startsWith('+')) p = /^967\d{9}$/.test(p) ? '+' + p : '+967' + p.replace(/^0/, '');
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : null;
}
