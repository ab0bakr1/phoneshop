import { DomainError } from '../common/errors';
import type { Tx } from '../common/transaction';

/** Shop routes act for the signed-in customer only. The id never comes from the request. */
export async function customerOf(db: Tx, userId: string) {
  const account = await db.customerAccount.findUnique({ where: { userId }, include: { customer: true, user: true } });
  if (!account) throw new DomainError('FORBIDDEN', 403);
  return account;
}
