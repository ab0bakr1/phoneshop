import type { Tx } from '../common/transaction';
import type { PrismaService } from '../prisma/prisma.service';

/** Live warranties on a device: its shop sales, and repairs done under its IMEI. */
export async function activeWarranties(db: Tx | PrismaService, productUnitId: string | null, imei: string | null) {
  const sold = productUnitId ? await db.saleItem.findMany({ where: { productUnitId }, select: { id: true } }) : [];
  const repaired = imei ? await db.repairTicket.findMany({ where: { imei }, select: { id: true } }) : [];
  return db.warranty.findMany({ where: { voidedAt: null, endsAt: { gt: new Date() },
    OR: [{ saleItemId: { in: sold.map((s) => s.id) } }, { repairTicketId: { in: repaired.map((r) => r.id) } }] } });
}

/** SRS 11.1: the shop owns the device again, so its warranties end. `sourceId` lets a reversal restore them. */
export async function voidOnReacquisition(tx: Tx, userId: string, productUnitId: string, imei: string | null, sourceId: string) {
  const ids = (await activeWarranties(tx, productUnitId, imei)).map((w) => w.id);
  await tx.warranty.updateMany({ where: { id: { in: ids }, voidedAt: null },
    data: { voidedAt: new Date(), voidedBy: userId, voidReason: 'device reacquired by the shop', voidSourceId: sourceId } });
  return ids;
}

export const restoreWarranties = (tx: Tx, sourceId: string) => tx.warranty.updateMany({ where: { voidSourceId: sourceId },
  data: { voidedAt: null, voidedBy: null, voidReason: null, voidSourceId: null } });
