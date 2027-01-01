import { CurrencyCode, roundMoney } from '@phoneshop/shared';
import type { AuditService } from '../common/audit.service';
import type { Tx } from '../common/transaction';
import { Prisma } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

const zero = () => new Prisma.Decimal(0);

/** SRS 10.2. `received` ignores reversed receipts; `paid` ignores reversed allocations. Order currency. */
export async function purchaseBalance(db: Tx | PrismaService, purchaseId: string) {
  const items = await db.purchaseItem.findMany({ where: { purchaseId } });
  const lines = await db.purchaseReceiptItem.findMany({ where: { receipt: { purchaseId, reversedAt: null } } });
  const received = lines.reduce((sum, l) => sum.plus(items.find((i) => i.id === l.purchaseItemId)!.unitCost.times(l.receivedQuantity)), zero());
  const sum = await db.purchasePaymentAllocation.aggregate({ _sum: { documentCurrencyAmount: true }, where: { purchaseId, reversedAt: null } });
  return { received, paid: sum._sum.documentCurrencyAmount ?? zero() };
}

/** The most an order may be paid: its value while it is open (advance), what arrived once closed. */
export function payableCap(status: string, total: Prisma.Decimal, received: Prisma.Decimal) {
  if (status === 'CLOSED') return received;
  return ['ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED'].includes(status) ? total : zero();
}

/**
 * Call with the purchase row locked, after its status or receipts changed.
 * Money above the cap returns to its disbursement as supplier credit; newest allocations first.
 */
export async function releaseExcess(tx: Tx, audit: AuditService, userId: string, purchaseId: string, reason: string) {
  const p = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId } });
  const { received, paid } = await purchaseBalance(tx, purchaseId);
  let excess = paid.minus(payableCap(p.status, p.totalAmount, received));
  if (excess.lte(0)) return;
  const released = excess.toFixed();
  const rows = await tx.purchasePaymentAllocation.findMany({ where: { purchaseId, reversedAt: null },
    include: { disbursement: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  for (const a of rows) {
    if (excess.lte(0)) break;
    await tx.purchasePaymentAllocation.update({ where: { id: a.id }, data: { reversedAt: new Date(), reversedBy: userId, reversalReason: reason } });
    const keepDoc = a.documentCurrencyAmount.minus(excess);
    excess = excess.minus(a.documentCurrencyAmount);
    if (keepDoc.lte(0)) continue;
    const keep = roundMoney(a.allocatedAmount.times(keepDoc).div(a.documentCurrencyAmount).toFixed(), a.disbursement.currencyCode as CurrencyCode).toFixed();
    if (Number(keep) === 0) continue;
    await tx.purchasePaymentAllocation.create({ data: { purchaseId, disbursementId: a.disbursementId, allocatedAmount: keep,
      documentCurrencyAmount: keepDoc, exchangeRate: a.exchangeRate } });
  }
  await audit.record(tx, { userId, action: 'purchase.payment.release', entityType: 'purchase', entityId: purchaseId, after: { released, reason } });
}
