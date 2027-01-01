import Decimal from 'decimal.js';
import { CURRENCY_DECIMALS, CurrencyCode, dec, DecimalInput, roundMoney, westernNumber } from './index';

/** A non-negative amount that fits the currency and DECIMAL(18,2), or null. */
export function parseAmount(input: string, currency: CurrencyCode, allowZero = false): string | null {
  const text = westernNumber(input);
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(text)) return null;
  const value = new Decimal(text);
  if (value.decimalPlaces() > CURRENCY_DECIMALS[currency] || (value.isZero() && !allowZero)) return null;
  return value.toFixed();
}

/**
 * SRS 4.1, 7.3. What `amount` (payment currency) settles on an invoice that still owes `remaining`.
 * `usdRate` is rials per dollar at payment time. A difference smaller than the smallest payable
 * unit closes the invoice exactly. Returns null when the amount is more than what is owed.
 */
export function settle(remaining: DecimalInput, amount: DecimalInput, payCurrency: CurrencyCode,
  invoiceCurrency: CurrencyCode, usdRate: DecimalInput): Decimal | null {
  const owed = dec(remaining), paid = dec(amount), rate = dec(usdRate);
  if (owed.lte(0)) return null;
  if (payCurrency === invoiceCurrency) return paid.gt(owed) ? null : paid;
  const needed = payCurrency === 'YER' ? owed.times(rate) : owed.div(rate);
  const unit = new Decimal(1).div(new Decimal(10).pow(CURRENCY_DECIMALS[payCurrency]));
  if (paid.minus(needed).abs().lt(unit)) return owed;
  const value = roundMoney(payCurrency === 'YER' ? paid.div(rate) : paid.times(rate), invoiceCurrency);
  return value.gt(owed) ? null : value;
}

/** The smallest payment that closes `remaining`: used when a transfer is larger than what is owed. */
export function amountToClose(remaining: DecimalInput, payCurrency: CurrencyCode, invoiceCurrency: CurrencyCode, usdRate: DecimalInput): Decimal {
  const owed = dec(remaining);
  if (payCurrency === invoiceCurrency) return owed;
  const needed = payCurrency === 'YER' ? owed.times(dec(usdRate)) : owed.div(dec(usdRate));
  return needed.toDecimalPlaces(CURRENCY_DECIMALS[payCurrency], Decimal.ROUND_UP);
}
