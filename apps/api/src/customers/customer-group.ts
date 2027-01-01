import { DomainError } from '../common/errors';
import type { Tx } from '../common/transaction';

/**
 * Merged files keep their own records. Later units (sales, repairs, buyback) must
 * query a customer's history with `customerId: { in: await customerGroupIds(tx, id) }`.
 */
export async function customerGroupIds(tx: Pick<Tx, 'customer'>, id: string): Promise<string[]> {
  const file = await tx.customer.findUnique({ where: { id }, select: { mergedIntoCustomerId: true } });
  if (!file) throw new DomainError('NOT_FOUND', 404);
  const primary = file.mergedIntoCustomerId ?? id;
  const merged = await tx.customer.findMany({ where: { mergedIntoCustomerId: primary }, select: { id: true } });
  return [primary, ...merged.map((m) => m.id)];
}
