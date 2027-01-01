// Pure storefront rules, kept apart from React so they can be tested with node.
import { dec, roundMoney } from '@phoneshop/shared';

/** The same limits the API enforces on an order. */
export const MAX_QTY = 10;
export const MAX_LINES = 20;

export interface CartLine { productId: string; variantId: string; quantity: number }

export const clampQty = (n: number) => Math.min(MAX_QTY, Math.max(1, Math.trunc(n) || 1));

/** Drops anything in storage that is not a cart line: one bad entry must not break the page. */
export function cleanCart(value: unknown): CartLine[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((l): CartLine[] => {
    if (!l || typeof l.productId !== 'string' || typeof l.variantId !== 'string' || seen.has(l.variantId)) return [];
    seen.add(l.variantId);
    return [{ productId: l.productId, variantId: l.variantId, quantity: clampQty(Number(l.quantity)) }];
  }).slice(0, MAX_LINES);
}

export type AddResult = { ok: true; lines: CartLine[] } | { ok: false; reason: 'MAX_QTY' | 'MAX_LINES' };

export function addLine(lines: CartLine[], productId: string, variantId: string): AddResult {
  const line = lines.find((l) => l.variantId === variantId);
  if (line) {
    if (line.quantity >= MAX_QTY) return { ok: false, reason: 'MAX_QTY' };
    return { ok: true, lines: lines.map((l) => (l === line ? { ...l, quantity: l.quantity + 1 } : l)) };
  }
  if (lines.length >= MAX_LINES) return { ok: false, reason: 'MAX_LINES' };
  return { ok: true, lines: [...lines, { productId, variantId, quantity: 1 }] };
}

export const lineTotal = (priceYER: string, quantity: number) => dec(priceYER).times(quantity).toFixed();

/** For display only (SRS 6.1): the server computes the amount that is charged. The delivery fee is not taxed. */
export function estimate(lines: { priceYER: string; quantity: number }[], taxRatePercent: string, feeYER: string) {
  let subtotal = dec('0'), tax = dec('0');
  for (const l of lines) {
    const amount = dec(l.priceYER).times(l.quantity);
    subtotal = subtotal.plus(amount);
    tax = tax.plus(roundMoney(amount.times(taxRatePercent).div(100), 'YER'));
  }
  const fee = dec(feeYER);
  return { subtotal: subtotal.toFixed(), tax: tax.toFixed(), fee: fee.toFixed(), total: subtotal.plus(tax).plus(fee).toFixed() };
}

/** Thousands separators on the string itself, so no amount passes through a float. */
export function groupDigits(value: string) {
  const [int, fraction] = value.split('.');
  return int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction ? `.${fraction}` : '');
}

/** SRS 6.4: payment status is separate from the order's progress. */
export function paymentState(invoice: { status: string; paidAmount: string; remainingAmount: string } | null) {
  if (!invoice || invoice.status !== 'ISSUED') return null;
  if (dec(invoice.remainingAmount).lte(0)) return 'PAID' as const;
  return dec(invoice.paidAmount).gt(0) ? 'PARTIALLY_PAID' as const : 'UNPAID' as const;
}
