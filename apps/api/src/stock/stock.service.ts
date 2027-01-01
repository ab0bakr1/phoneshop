import { Inject, Injectable } from '@nestjs/common';
import { CurrencyCode } from '@phoneshop/shared';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { Tx } from '../common/transaction';
import { validPrice } from '../catalog/price';
import { ExchangeRatesService } from '../currencies/exchange-rates.service';
import { PrismaService } from '../prisma/prisma.service';

export interface Cost { unitCost: string; currencyCode: CurrencyCode }
export interface Opening extends Cost { variantId: string; reason: string; quantity?: number; imei?: string | null; serialNumber?: string | null }
export interface Request { variantId: string; productUnitId?: string | null; quantityDelta: number; reason: string }

@Injectable()
export class StockService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(ExchangeRatesService) private readonly rates: ExchangeRatesService) {}

  private branch(db: Tx | PrismaService) { return db.branch.findUniqueOrThrow({ where: { code: 'MAIN' } }); }

  private async snapshot(tx: Tx, c: Cost) {
    const { price } = validPrice({ price: c.unitCost, currencyCode: c.currencyCode });
    const s = await this.rates.snapshot(price, c.currencyCode, undefined, tx);
    return { unitCost: s.amount, currencyCode: s.currencyCode, exchangeRate: s.exchangeRate, unitCostYER: s.amountYER };
  }

  /** Atomic upsert, so concurrent receipts cannot lose an update to the weighted average. */
  addQuantity(tx: Tx, branchId: string, variantId: string, qty: number, costYER: string) {
    return tx.$executeRaw`
      INSERT INTO "inventories" AS i ("branchId","variantId","quantity","averageCostYER")
      VALUES (${branchId}::uuid, ${variantId}::uuid, ${qty}::numeric, ${costYER}::numeric)
      ON CONFLICT ("branchId","variantId") DO UPDATE SET "quantity" = i."quantity" + EXCLUDED."quantity",
        "averageCostYER" = round((i."quantity" * coalesce(i."averageCostYER", 0) + EXCLUDED."quantity" * EXCLUDED."averageCostYER")
          / (i."quantity" + EXCLUDED."quantity"), 2)`;
  }

  opening(userId: string, key: string, input: Opening) {
    return this.idem.run({ actorKey: userId, scope: `stock.opening:${input.variantId}`, key, payload: input }, async (tx) => {
      const variant = await tx.productVariant.findUnique({ where: { id: input.variantId }, include: { product: true } });
      if (!variant) throw new DomainError('NOT_FOUND', 404);
      if (!variant.isActive || !variant.product.isActive) throw new DomainError('ITEM_INACTIVE', 409);
      const serialized = variant.stockType === 'SERIALIZED';
      const quantity = serialized ? 1 : input.quantity;
      if (!quantity || (serialized && (input.quantity ?? 1) !== 1) || (!serialized && (input.imei || input.serialNumber)))
        throw new DomainError('VALIDATION_FAILED', 400, { key: 'quantity' });
      const { id: branchId } = await this.branch(tx);
      const cost = await this.snapshot(tx, input);
      let productUnitId: string | undefined;
      if (serialized) {
        // ON CONFLICT avoids aborting the transaction on a duplicate IMEI.
        const rows = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO "product_units" ("id","variantId","imei","serialNumber","status","branchId")
          VALUES (gen_random_uuid(), ${variant.id}::uuid, ${input.imei ?? null}, ${input.serialNumber ?? null}, 'AVAILABLE', ${branchId}::uuid)
          ON CONFLICT DO NOTHING RETURNING "id"`;
        if (!rows[0]) throw new DomainError('IMEI_TAKEN', 409);
        productUnitId = rows[0].id;
        await tx.productUnitAcquisition.create({ data: { productUnitId, variantId: variant.id, costSource: 'OPENING', ...cost } });
      } else await this.addQuantity(tx, branchId, variant.id, quantity, cost.unitCostYER);
      const movement = await tx.stockMovement.create({ data: { branchId, variantId: variant.id, productUnitId, quantity,
        movementType: 'OPENING_BALANCE', sourceType: 'OPENING', sourceId: productUnitId ?? variant.id,
        performedBy: userId, reason: input.reason, unitCostYER: cost.unitCostYER } });
      await this.audit.record(tx, { userId, action: 'stock.opening', entityType: 'stock_movement', entityId: movement.id,
        after: { ...input, ...cost } });
      return { movementId: movement.id, productUnitId: productUnitId ?? null };
    });
  }

  request(userId: string, key: string, input: Request) {
    return this.idem.run({ actorKey: userId, scope: `stock.adjust.request:${input.variantId}`, key, payload: input }, async (tx) => {
      const variant = await tx.productVariant.findUnique({ where: { id: input.variantId } });
      if (!variant) throw new DomainError('NOT_FOUND', 404);
      const serialized = variant.stockType === 'SERIALIZED';
      if (serialized !== !!input.productUnitId || (serialized && Math.abs(input.quantityDelta) !== 1))
        throw new DomainError('VALIDATION_FAILED', 400, { key: 'productUnitId' });
      if (input.productUnitId && !(await tx.productUnit.findFirst({ where: { id: input.productUnitId, variantId: variant.id } })))
        throw new DomainError('NOT_FOUND', 404);
      const { id: branchId } = await this.branch(tx);
      const row = await tx.stockAdjustment.create({ data: { ...input, branchId, requestedBy: userId } });
      await this.audit.record(tx, { userId, action: 'stock.adjust.request', entityType: 'stock_adjustment', entityId: row.id, after: input });
      return { id: row.id };
    });
  }

  /** Claims the PENDING row first: a second reviewer waits for it, then matches nothing. */
  private async claim(tx: Tx, id: string, userId: string, status: string, rejectionReason?: string) {
    const { count } = await tx.stockAdjustment.updateMany({ where: { id, status: 'PENDING' },
      data: { status, reviewedBy: userId, reviewedAt: new Date(), rejectionReason } });
    if (!count) throw new DomainError('ADJUSTMENT_NOT_PENDING', 409);
    return tx.stockAdjustment.findUniqueOrThrow({ where: { id } });
  }

  approve(userId: string, key: string, id: string, cost?: Cost) {
    return this.idem.run({ actorKey: userId, scope: `stock.adjust.approve:${id}`, key, payload: cost ?? {} }, async (tx) => {
      const a = await this.claim(tx, id, userId, 'APPROVED');
      const delta = a.quantityDelta.toNumber(); // a whole count, not money
      let unitCostYER: string | undefined;
      if (a.productUnitId) {
        const { count } = await tx.productUnit.updateMany({
          where: { id: a.productUnitId, branchId: a.branchId, status: delta < 0 ? 'AVAILABLE' : 'WRITTEN_OFF' },
          data: { status: delta < 0 ? 'WRITTEN_OFF' : 'AVAILABLE' } });
        if (!count) throw new DomainError('STOCK_UNAVAILABLE', 409);
        const cycle = await tx.productUnitAcquisition.findFirst({ where: { productUnitId: a.productUnitId, endedAt: null } });
        unitCostYER = cycle?.unitCostYER.toFixed();
      } else {
        const where = { branchId_variantId: { branchId: a.branchId, variantId: a.variantId } };
        const stock = await tx.inventory.findUnique({ where });
        if (delta > 0) {
          unitCostYER = stock?.averageCostYER?.toFixed() ?? (cost && (await this.snapshot(tx, cost)).unitCostYER);
          if (!unitCostYER) throw new DomainError('COST_REQUIRED', 400);
          await this.addQuantity(tx, a.branchId, a.variantId, delta, unitCostYER);
        } else {
          // The condition and the decrement are one statement: the balance never drops below the reserved amount.
          const count = await tx.$executeRaw`UPDATE "inventories" SET "quantity" = "quantity" + ${delta}::numeric
            WHERE "branchId" = ${a.branchId}::uuid AND "variantId" = ${a.variantId}::uuid
              AND "quantity" + ${delta}::numeric >= "reservedQuantity"`;
          if (!count) throw new DomainError('STOCK_UNAVAILABLE', 409);
          unitCostYER = stock?.averageCostYER?.toFixed();
        }
      }
      await tx.stockMovement.create({ data: { branchId: a.branchId, variantId: a.variantId, productUnitId: a.productUnitId,
        movementType: delta > 0 ? 'ADJUSTMENT_IN' : 'ADJUSTMENT_OUT', quantity: a.quantityDelta, sourceType: 'STOCK_ADJUSTMENT',
        sourceId: a.id, performedBy: userId, reason: a.reason, unitCostYER } });
      await this.audit.record(tx, { userId, action: 'stock.adjust.approve', entityType: 'stock_adjustment', entityId: id,
        after: { status: 'APPROVED', selfApproved: a.requestedBy === userId } });
      return { id, status: 'APPROVED' };
    });
  }

  reject(userId: string, key: string, id: string, reason: string) {
    return this.idem.run({ actorKey: userId, scope: `stock.adjust.reject:${id}`, key, payload: { reason } }, async (tx) => {
      await this.claim(tx, id, userId, 'REJECTED', reason);
      await this.audit.record(tx, { userId, action: 'stock.adjust.reject', entityType: 'stock_adjustment', entityId: id, after: { reason } });
      return { id, status: 'REJECTED' };
    });
  }

  async levels(variantId: string, withCost: boolean) {
    const { id: branchId } = await this.branch(this.prisma);
    const stock = await this.prisma.inventory.findUnique({ where: { branchId_variantId: { branchId, variantId } } });
    const units = await this.prisma.productUnit.findMany({ where: { variantId, branchId }, orderBy: { id: 'asc' },
      select: { id: true, imei: true, serialNumber: true, status: true } });
    const variant = await this.prisma.productVariant.findUnique({ where: { id: variantId },
      select: { sku: true, stockType: true, product: { select: { name: true } } } });
    if (!variant) throw new DomainError('NOT_FOUND', 404);
    return { sku: variant.sku, name: variant.product.name, stockType: variant.stockType, quantity: stock?.quantity.toFixed() ?? '0', reservedQuantity: stock?.reservedQuantity.toFixed() ?? '0',
      ...(withCost && { averageCostYER: stock?.averageCostYER?.toFixed() ?? null }), units };
  }

  async pending(page: number) {
    const rows = await this.prisma.stockAdjustment.findMany({ where: { status: 'PENDING' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      skip: (page - 1) * 50, take: 50 });
    const variants = await this.prisma.productVariant.findMany({ where: { id: { in: rows.map((r) => r.variantId) } } });
    const users = await this.prisma.user.findMany({ where: { id: { in: rows.map((r) => r.requestedBy) } }, select: { id: true, fullName: true } });
    return rows.map((r) => ({ id: r.id, variantId: r.variantId, sku: variants.find((v) => v.id === r.variantId)?.sku,
      quantityDelta: r.quantityDelta.toFixed(), reason: r.reason, requestedBy: users.find((u) => u.id === r.requestedBy)?.fullName }));
  }
}
