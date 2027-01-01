import Decimal from 'decimal.js';
import { CURRENCY_DECIMALS, CurrencyCode } from './money';
import { westernNumber } from './settings';

export const PRODUCT_TYPES = ['PHONE', 'ACCESSORY', 'SPARE_PART'] as const;
export const VARIANT_CONDITIONS = ['NEW', 'USED'] as const;
export const SERVICE_TYPES = ['REPAIR', 'SOFTWARE'] as const;
export type ProductType = (typeof PRODUCT_TYPES)[number];
export type VariantCondition = (typeof VARIANT_CONDITIONS)[number];
export type ServiceType = (typeof SERVICE_TYPES)[number];

/** A positive price that fits DECIMAL(18,2) and the currency, or null. It is rejected, never rounded. */
export function parsePrice(input: string, currency: CurrencyCode): string | null {
  const text = westernNumber(input);
  if (!/^\d{1,16}(\.\d{1,2})?$/.test(text)) return null;
  const value = new Decimal(text);
  return value.gt(0) && value.decimalPlaces() <= CURRENCY_DECIMALS[currency] ? value.toFixed() : null;
}

/** SKU and service code: Western digits, upper case, so one code cannot be entered twice. */
export function normalizeCode(input: string): string | null {
  const code = westernNumber(input).toUpperCase();
  return /^[A-Z0-9][A-Z0-9._/-]{0,63}$/.test(code) ? code : null;
}

export const EXPENSE_CATEGORIES = ['RENT', 'UTILITIES', 'SALARIES', 'SHIPPING', 'DEVICE_PREP', 'OTHER'] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];
