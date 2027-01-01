import { CurrencyCode, parsePrice } from '@phoneshop/shared';
import { DomainError } from '../common/errors';
import type { Tx } from '../common/transaction';

export interface PriceInput { price: string; currencyCode: CurrencyCode }
export const isUniqueViolation = (e: unknown) => (e as { code?: string }).code === 'P2002';

export function validPrice(input: PriceInput): PriceInput {
  const price = parsePrice(input.price, input.currencyCode);
  if (!price) throw new DomainError('VALIDATION_FAILED', 400, { key: 'price' });
  return { price, currencyCode: input.currencyCode };
}

/** Server time, strictly after the previous change. Call with the owner row locked. */
export async function nextEffectiveAt(tx: Tx, previous?: Date): Promise<Date> {
  const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  return previous && now <= previous ? new Date(previous.getTime() + 1) : now;
}
