import Decimal from 'decimal.js';

/** SRS 4.1 — money is never a JS number. */
export type DecimalInput = string | Decimal;
export const CURRENCY_DECIMALS = { YER: 0, USD: 2 } as const;
export type CurrencyCode = keyof typeof CURRENCY_DECIMALS;

export function dec(value: DecimalInput): Decimal {
  if (typeof value === 'number') throw new TypeError('Money must be a string or Decimal, not number');
  const d = new Decimal(value);
  if (!d.isFinite()) throw new TypeError('Money must be finite');
  return d;
}

export function roundMoney(amount: DecimalInput, currency: CurrencyCode): Decimal {
  return dec(amount).toDecimalPlaces(CURRENCY_DECIMALS[currency], Decimal.ROUND_HALF_UP);
}

/** Round each line first, then add. */
export function sumLines(lines: DecimalInput[], currency: CurrencyCode): Decimal {
  return lines.reduce<Decimal>((total, l) => total.plus(roundMoney(l, currency)), new Decimal(0));
}

export function toYER(amount: DecimalInput, currency: CurrencyCode, exchangeRate: DecimalInput): Decimal {
  const rate = dec(exchangeRate);
  if (rate.lte(0)) throw new RangeError('exchangeRate must be positive');
  if (rate.decimalPlaces() > 6) throw new RangeError('exchangeRate allows 6 decimal places');
  if (currency === 'YER' && !rate.eq(1)) throw new RangeError('YER exchangeRate must be 1');
  return roundMoney(roundMoney(amount, currency).times(rate), 'YER');
}
