import Decimal from 'decimal.js';

/** Arabic and Persian digits and the Arabic decimal separator become Western ones. */
export const westernNumber = (input: string): string => input.trim()
  .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
  .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
  .replace(/٫/g, '.');

/** SRS 5.3, 6.1, 6.3, 11.1. A closed list: a new setting is added here. */
export const SETTINGS = {
  'tax.ratePercent': { default: '0', decimals: 2, min: 0, max: 100 },
  'delivery.feeYER': { default: '0', decimals: 0, min: 0, max: 999_999_999 },
  'returns.windowDays': { default: '0', decimals: 0, min: 0, max: 3650 },
  'reservation.ttlHours': { default: '24', decimals: 0, min: 1, max: 720 },
  'warranty.productDays': { default: '0', decimals: 0, min: 0, max: 3650 },
  'warranty.repairDays': { default: '0', decimals: 0, min: 0, max: 3650 },
  'warranty.repairTerms': { default: '', text: true },
  'warranty.repairExclusions': { default: '', text: true },
  'warranty.productTerms': { default: '', text: true },
  'warranty.productExclusions': { default: '', text: true },
} as const;
export type SettingKey = keyof typeof SETTINGS;
export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];

/** Canonical text of a valid value, or null. */
export function parseSetting(key: SettingKey, input: string): string | null {
  const spec = SETTINGS[key];
  if ('text' in spec) return input.trim().length <= 1000 ? input.trim() : null;
  const text = westernNumber(input);
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(text)) return null;
  const { decimals, min, max } = spec;
  const value = new Decimal(text);
  return value.decimalPlaces() > decimals || value.lt(min) || value.gt(max) ? null : value.toFixed();
}

/** A positive rate that fits DECIMAL(18,6), or null. */
export function parseRate(input: string): string | null {
  const text = westernNumber(input);
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(text)) return null;
  const value = new Decimal(text);
  return value.gt(0) ? value.toFixed() : null;
}
