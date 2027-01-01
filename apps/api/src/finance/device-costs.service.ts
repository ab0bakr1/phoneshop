import { Inject, Injectable } from '@nestjs/common';
import { parseAmount, CurrencyCode, toYER } from '@phoneshop/shared';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { lockRows, Tx } from '../common/transaction';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StockService } from '../stock/stock.service';
import { expenseUse } from './expenses.service';

const IN_STOCK = ['AVAILABLE', 'RESERVED', 'PENDING_INSPECTION'];

/** SRS 5.4: the device cost is its acquisition cost plus this. Sales (unit 8) snapshot it. */
export async function deviceCostYER(db: Tx | PrismaService, acquisitionId: string) {
  const a = await db.productUnitAcquisition.findUniqueOrThrow({ where: { id: acquisitionId } });
  const s = await db.unitCostAdjustment.aggregate({ _sum: { amountYER: true }, where: { acquisitionId } });
  return a.unitCostYER.plus(s._sum.amountYER ?? 0);
}

@Injectable()
export class DeviceCostsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(StockService) private readonly stock: StockService) {}

  /** Locks the device; costs change only while it is in stock and its ownership cycle is open. */
  private async openCycle(tx: Tx, productUnitId: string) {
    await lockRows(tx, 'product_units', [productUnitId]);
    const unit = await tx.productUnit.findUnique({ where: { id: productUnitId } });
    if (!unit) throw new DomainError('NOT_FOUND', 404);
    const cycle = await tx.productUnitAcquisition.findFirst({ where: { productUnitId, endedAt: null } });
    if (!cycle || !IN_STOCK.includes(unit.status)) throw new DomainError('UNIT_NOT_IN_STOCK', 409);
    return { unit, cycle };
  }

  /** A spare part leaves stock at its average cost and becomes part of the device cost. */
  addPart(userId: string, key: string, productUnitId: string, input: { variantId: string; quantity: number }) {
    return this.idem.run({ actorKey: userId, scope: `device.part:${productUnitId}`, key, payload: input }, async (tx) => {
      const { unit, cycle } = await this.openCycle(tx, productUnitId);
      const { variantId, quantity } = input;
      const variant = await tx.productVariant.findUnique({ where: { id: variantId }, include: { product: true } });
      if (!variant) throw new DomainError('NOT_FOUND', 404);
      if (variant.stockType !== 'QUANTITY' || variant.product.productType !== 'SPARE_PART')
        throw new DomainError('VALIDATION_FAILED', 400, { key: 'variantId' });
      const rows = await tx.$queryRaw<{ cost: string | null }[]>`
        UPDATE "inventories" SET "quantity" = "quantity" - ${quantity}::int
        WHERE "branchId" = ${unit.branchId}::uuid AND "variantId" = ${variantId}::uuid AND "quantity" - ${quantity}::int >= "reservedQuantity"
        RETURNING "averageCostYER"::text AS cost`;
      if (!rows[0]) throw new DomainError('STOCK_UNAVAILABLE', 409);
      const unitCostYER = rows[0].cost;
      if (unitCostYER === null) throw new DomainError('COST_REQUIRED', 400);
      const id = randomUUID();
      const amount = new Prisma.Decimal(unitCostYER).times(quantity).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP);
      const movement = await tx.stockMovement.create({ data: { branchId: unit.branchId, variantId, quantity: -quantity,
        movementType: 'DEVICE_PART_ISSUE', sourceType: 'UNIT_COST_ADJUSTMENT', sourceId: id, performedBy: userId,
        reason: 'device preparation', unitCostYER } });
      await tx.unitCostAdjustment.create({ data: { id, acquisitionId: cycle.id, type: 'PART', stockMovementId: movement.id,
        amount, currencyCode: 'YER', exchangeRate: '1', amountYER: amount, createdBy: userId } });
      await this.audit.record(tx, { userId, action: 'device.cost.part', entityType: 'product_unit', entityId: productUnitId,
        after: { ...input, amountYER: amount.toFixed() } });
      return { id };
    });
  }

  /** An external service: part or all of a DEVICE_PREP expense, at the expense's own rate. */
  addService(userId: string, key: string, productUnitId: string, input: { expenseId: string; amount: string }) {
    return this.idem.run({ actorKey: userId, scope: `device.service:${productUnitId}`, key, payload: input }, async (tx) => {
      // Lock order everywhere: expense, then device.
      await lockRows(tx, 'expenses', [input.expenseId]);
      const e = await tx.expense.findUnique({ where: { id: input.expenseId } });
      if (!e) throw new DomainError('NOT_FOUND', 404);
      if (e.status !== 'RECORDED') throw new DomainError('EXPENSE_STATE', 409);
      // SRS 5.4: technicians' wages and overheads never enter a device cost.
      if (e.category !== 'DEVICE_PREP') throw new DomainError('VALIDATION_FAILED', 400, { key: 'expenseId' });
      const currency = e.currencyCode as CurrencyCode;
      const amount = parseAmount(input.amount, currency);
      if (!amount) throw new DomainError('VALIDATION_FAILED', 400, { key: 'amount' });
      const { loaded } = (await expenseUse(tx, [e.id]))(e.id);
      if (loaded.plus(amount).gt(e.amount)) throw new DomainError('OVER_EXPENSE_LOAD', 409);
      const { cycle } = await this.openCycle(tx, productUnitId);
      const row = await tx.unitCostAdjustment.create({ data: { acquisitionId: cycle.id, type: 'EXTERNAL_SERVICE', expenseId: e.id,
        amount, currencyCode: currency, exchangeRate: e.exchangeRate, amountYER: toYER(amount, currency, e.exchangeRate.toFixed()).toFixed(),
        createdBy: userId } });
      await this.audit.record(tx, { userId, action: 'device.cost.service', entityType: 'product_unit', entityId: productUnitId, after: input });
      return { id: row.id };
    });
  }

  /** SRS 5.4: corrected by an opposite entry; a part goes back to stock at the cost it left with. */
  reverse(userId: string, permissions: Set<string>, key: string, id: string, reason: string) {
    return this.idem.run({ actorKey: userId, scope: `device.cost.reverse:${id}`, key, payload: { reason } }, async (tx) => {
      const a = await tx.unitCostAdjustment.findUnique({ where: { id } });
      if (!a) throw new DomainError('NOT_FOUND', 404);
      if (a.type === 'REVERSAL') throw new DomainError('COST_ADJUSTMENT_REVERSED', 409);
      if (!permissions.has(a.type === 'PART' ? 'cost.parts' : 'expenses.manage')) throw new DomainError('FORBIDDEN', 403);
      if (a.expenseId) await lockRows(tx, 'expenses', [a.expenseId]);
      const cycle = await tx.productUnitAcquisition.findUniqueOrThrow({ where: { id: a.acquisitionId } });
      const { cycle: open, unit } = await this.openCycle(tx, cycle.productUnitId);
      if (open.id !== cycle.id) throw new DomainError('UNIT_NOT_IN_STOCK', 409);
      // Checked under the device lock.
      if (await tx.unitCostAdjustment.findUnique({ where: { reversesId: id } })) throw new DomainError('COST_ADJUSTMENT_REVERSED', 409);
      const row = await tx.unitCostAdjustment.create({ data: { acquisitionId: a.acquisitionId, type: 'REVERSAL', reversesId: id,
        expenseId: a.expenseId, amount: a.amount.negated(), currencyCode: a.currencyCode, exchangeRate: a.exchangeRate,
        amountYER: a.amountYER.negated(), createdBy: userId } });
      if (a.stockMovementId) {
        const m = await tx.stockMovement.findUniqueOrThrow({ where: { id: a.stockMovementId } });
        const quantity = m.quantity.negated();
        await this.stock.addQuantity(tx, unit.branchId, m.variantId, quantity.toNumber(), m.unitCostYER!.toFixed());
        await tx.stockMovement.create({ data: { branchId: unit.branchId, variantId: m.variantId, quantity, movementType: 'DEVICE_PART_RETURN',
          sourceType: 'UNIT_COST_ADJUSTMENT', sourceId: row.id, performedBy: userId, reason, unitCostYER: m.unitCostYER } });
      }
      await this.audit.record(tx, { userId, action: 'device.cost.reverse', entityType: 'product_unit', entityId: cycle.productUnitId,
        after: { adjustmentId: id, reason } });
      return { id: row.id };
    });
  }

  async get(productUnitId: string) {
    const unit = await this.prisma.productUnit.findUnique({ where: { id: productUnitId } });
    if (!unit) throw new DomainError('NOT_FOUND', 404);
    const cycle = await this.prisma.productUnitAcquisition.findFirst({ where: { productUnitId, voidedAt: null }, orderBy: { acquiredAt: 'desc' } });
    if (!cycle) return { baseCostYER: null, totalCostYER: null, entries: [] };
    const rows = await this.prisma.unitCostAdjustment.findMany({ where: { acquisitionId: cycle.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return { baseCostYER: cycle.unitCostYER.toFixed(), totalCostYER: (await deviceCostYER(this.prisma, cycle.id)).toFixed(),
      entries: rows.map((r) => ({ id: r.id, type: r.type, amount: r.amount.toFixed(), currencyCode: r.currencyCode,
        amountYER: r.amountYER.toFixed(), reversed: rows.some((x) => x.reversesId === r.id) })) };
  }
}
