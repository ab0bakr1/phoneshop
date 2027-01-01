import { Inject, Injectable } from '@nestjs/common';
import { restoreWarranties, voidOnReacquisition } from '../warranties/reacquisition';
import { CurrencyCode, toYER } from '@phoneshop/shared';
import { isUniqueViolation, validPrice } from '../catalog/price';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { lockRows, Tx } from '../common/transaction';
import { ExchangeRatesService } from '../currencies/exchange-rates.service';
import { Prisma } from '../generated/prisma/client';
import { purchaseBalance, releaseExcess } from '../finance/purchase-balance';
import { PrismaService } from '../prisma/prisma.service';
import { StockService } from '../stock/stock.service';

export interface OrderInput {
  supplierId: string; currencyCode: CurrencyCode; supplierInvoiceNumber?: string | null;
  items: { variantId: string; quantity: number; unitCost: string }[];
}
export interface ReceiptLine { purchaseItemId: string; quantity?: number; units?: { imei?: string | null; serialNumber?: string | null }[] }

const zero = () => new Prisma.Decimal(0);
const invalid = (key: string) => new DomainError('VALIDATION_FAILED', 400, { key });

@Injectable()
export class PurchasesService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(ExchangeRatesService) private readonly rates: ExchangeRatesService,
              @Inject(StockService) private readonly stock: StockService) {}

  private async invoiceUnique<T>(work: Promise<T>): Promise<T> {
    try { return await work; }
    catch (e) { if (isUniqueViolation(e)) throw new DomainError('SUPPLIER_INVOICE_TAKEN', 409); throw e; }
  }

  /** Every state change goes through this lock, so receipts, reversals and cancels run one at a time. */
  private async locked(tx: Tx, id: string, ...allowed: string[]) {
    await lockRows(tx, 'purchases', [id]);
    const row = await tx.purchase.findUnique({ where: { id }, include: { items: true } });
    if (!row) throw new DomainError('NOT_FOUND', 404);
    if (!allowed.includes(row.status)) throw new DomainError('PURCHASE_STATE', 409, { status: row.status });
    return row;
  }

  private async assertActive(tx: Tx, supplierId: string, variantIds: string[]) {
    const supplier = await tx.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier) throw new DomainError('NOT_FOUND', 404);
    const variants = await tx.productVariant.findMany({ where: { id: { in: variantIds } }, include: { product: true } });
    if (variants.length !== variantIds.length) throw new DomainError('NOT_FOUND', 404);
    if (!supplier.isActive || variants.some((v) => !v.isActive || !v.product.isActive)) throw new DomainError('ITEM_INACTIVE', 409);
  }

  private async draft(tx: Tx, input: OrderInput) {
    const ids = input.items.map((i) => i.variantId);
    if (new Set(ids).size !== ids.length) throw invalid('items');
    await this.assertActive(tx, input.supplierId, ids);
    const items = input.items.map((i) => ({ variantId: i.variantId, quantity: i.quantity,
      unitCost: validPrice({ price: i.unitCost, currencyCode: input.currencyCode }).price }));
    const total = items.reduce((sum, i) => sum.plus(new Prisma.Decimal(i.unitCost).times(i.quantity)), zero());
    if (total.gte('1e13')) throw invalid('items'); // leaves room for the YER conversion in DECIMAL(18,2)
    const header = { supplierId: input.supplierId, currencyCode: input.currencyCode,
      supplierInvoiceNumber: input.supplierInvoiceNumber ?? null, totalAmount: total };
    return { header, items };
  }

  create(userId: string, key: string, input: OrderInput) {
    return this.invoiceUnique(this.idem.run({ actorKey: userId, scope: 'purchase.create', key, payload: input }, async (tx) => {
      const { header, items } = await this.draft(tx, input);
      const row = await tx.purchase.create({ data: { ...header, createdBy: userId, items: { create: items } } });
      await this.audit.record(tx, { userId, action: 'purchase.create', entityType: 'purchase', entityId: row.id, after: input });
      return { id: row.id };
    }));
  }

  update(userId: string, key: string, id: string, input: OrderInput) {
    return this.invoiceUnique(this.idem.run({ actorKey: userId, scope: `purchase.update:${id}`, key, payload: input }, async (tx) => {
      const before = await this.locked(tx, id, 'DRAFT');
      const { header, items } = await this.draft(tx, input);
      await tx.purchaseItem.deleteMany({ where: { purchaseId: id } });
      await tx.purchase.update({ where: { id }, data: { ...header, items: { create: items } } });
      await this.audit.record(tx, { userId, action: 'purchase.update', entityType: 'purchase', entityId: id, before, after: input });
      return { id };
    }));
  }

  order(userId: string, key: string, id: string) {
    return this.idem.run({ actorKey: userId, scope: `purchase.order:${id}`, key, payload: {} }, async (tx) => {
      const p = await this.locked(tx, id, 'DRAFT');
      await this.assertActive(tx, p.supplierId, p.items.map((i) => i.variantId));
      const s = await this.rates.snapshot(p.totalAmount.toFixed(), p.currencyCode as CurrencyCode, undefined, tx);
      const data = { status: 'ORDERED', orderedAt: new Date(), exchangeRate: s.exchangeRate, totalAmountYER: s.amountYER };
      await tx.purchase.update({ where: { id }, data });
      await this.audit.record(tx, { userId, action: 'purchase.order', entityType: 'purchase', entityId: id, after: data });
      return { id, status: 'ORDERED' };
    });
  }

  private end(userId: string, key: string, id: string, status: 'CANCELLED' | 'CLOSED', from: string[], reason: string) {
    return this.idem.run({ actorKey: userId, scope: `purchase.${status}:${id}`, key, payload: { reason } }, async (tx) => {
      const p = await this.locked(tx, id, ...from);
      await tx.purchase.update({ where: { id }, data: { status, statusReason: reason } });
      await releaseExcess(tx, this.audit, userId, id, reason);
      await this.audit.record(tx, { userId, action: `purchase.${status.toLowerCase()}`, entityType: 'purchase', entityId: id,
        before: { status: p.status }, after: { status, reason } });
      return { id, status };
    });
  }

  /** ORDERED means nothing is received: a partial receipt moves the order out of it. */
  cancel(userId: string, key: string, id: string, reason: string) {
    return this.end(userId, key, id, 'CANCELLED', ['DRAFT', 'ORDERED'], reason);
  }

  close(userId: string, key: string, id: string, reason: string) {
    return this.end(userId, key, id, 'CLOSED', ['PARTIALLY_RECEIVED'], reason);
  }

  /** Received quantity per purchase item, ignoring reversed receipts. */
  private async received(db: Tx | PrismaService, purchaseId: string) {
    const rows = await db.purchaseReceiptItem.findMany({ where: { receipt: { purchaseId, reversedAt: null } } });
    const sums = new Map<string, Prisma.Decimal>();
    for (const r of rows) sums.set(r.purchaseItemId, (sums.get(r.purchaseItemId) ?? zero()).plus(r.receivedQuantity));
    return sums;
  }

  receive(userId: string, key: string, id: string, lines: ReceiptLine[]) {
    return this.idem.run({ actorKey: userId, scope: `purchase.receive:${id}`, key, payload: lines }, async (tx) => {
      const p = await this.locked(tx, id, 'ORDERED', 'PARTIALLY_RECEIVED');
      if (new Set(lines.map((l) => l.purchaseItemId)).size !== lines.length) throw invalid('lines');
      const before = await this.received(tx, id);
      const variants = await tx.productVariant.findMany({ where: { id: { in: p.items.map((i) => i.variantId) } }, include: { product: true } });
      const { id: branchId } = await tx.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
      const currency = p.currencyCode as CurrencyCode;
      const exchangeRate = await this.rates.rateAt(currency, undefined, tx);
      const receipt = await tx.purchaseReceipt.create({ data: { purchaseId: id, branchId, receivedBy: userId, currencyCode: currency, exchangeRate } });

      const work = lines.map((line) => {
        const item = p.items.find((i) => i.id === line.purchaseItemId);
        if (!item) throw new DomainError('NOT_FOUND', 404);
        return { line, item, variant: variants.find((v) => v.id === item.variantId)! };
      }).sort((a, b) => (a.item.variantId < b.item.variantId ? -1 : 1)); // fixed lock order

      for (const { line, item, variant } of work) {
        if (!variant.isActive || !variant.product.isActive) throw new DomainError('ITEM_INACTIVE', 409);
        const serialized = variant.stockType === 'SERIALIZED';
        if (serialized ? !line.units?.length || line.quantity !== undefined : !line.quantity || line.units !== undefined) throw invalid('lines');
        const quantity = serialized ? line.units!.length : line.quantity!;
        const total = (before.get(item.id) ?? zero()).plus(quantity);
        if (total.gt(item.quantity)) throw new DomainError('OVER_RECEIPT', 409, { variantId: variant.id });
        before.set(item.id, total);

        const { id: receiptItemId } = await tx.purchaseReceiptItem.create({ data:
          { receiptId: receipt.id, purchaseItemId: item.id, variantId: variant.id, receivedQuantity: quantity } });
        const unitCostYER = toYER(item.unitCost.toFixed(), currency, exchangeRate).toFixed();
        const movement = { branchId, variantId: variant.id, movementType: 'PURCHASE_RECEIPT', sourceType: 'PURCHASE_RECEIPT',
          sourceId: receipt.id, performedBy: userId, reason: 'purchase receipt', unitCostYER };

        if (!serialized) {
          await this.stock.addQuantity(tx, branchId, variant.id, quantity, unitCostYER);
          await tx.stockMovement.create({ data: { ...movement, quantity } });
          continue;
        }
        for (const unit of line.units!) {
          const productUnitId = await this.takeUnit(tx, userId, receipt.id, branchId, variant.id, unit.imei ?? null, unit.serialNumber ?? null);
          await tx.productUnitAcquisition.create({ data: { productUnitId, variantId: variant.id, costSource: 'PURCHASE',
            purchaseReceiptItemId: receiptItemId, unitCost: item.unitCost, currencyCode: currency, exchangeRate, unitCostYER } });
          await tx.stockMovement.create({ data: { ...movement, productUnitId, quantity: 1 } });
        }
      }

      const status = p.items.every((i) => before.get(i.id)?.eq(i.quantity)) ? 'RECEIVED' : 'PARTIALLY_RECEIVED';
      await tx.purchase.update({ where: { id }, data: { status } });
      await this.audit.record(tx, { userId, action: 'purchase.receive', entityType: 'purchase_receipt', entityId: receipt.id,
        after: { purchaseId: id, exchangeRate, lines, status } });
      return { receiptId: receipt.id, status };
    });
  }

  /** SRS 5.4: a device the shop owned before keeps its record. */
  private async takeUnit(tx: Tx, userId: string, receiptId: string, branchId: string, variantId: string, imei: string | null, serialNumber: string | null) {
    const created = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "product_units" ("id","variantId","imei","serialNumber","status","branchId")
      VALUES (gen_random_uuid(), ${variantId}::uuid, ${imei}, ${serialNumber}, 'AVAILABLE', ${branchId}::uuid)
      ON CONFLICT DO NOTHING RETURNING "id"`;
    if (created[0]) return created[0].id;
    const reused = await tx.$queryRaw<{ id: string }[]>`
      UPDATE "product_units" SET "status" = 'AVAILABLE', "variantId" = ${variantId}::uuid, "branchId" = ${branchId}::uuid,
        "serialNumber" = coalesce(${serialNumber}, "serialNumber")
      WHERE "imei" = ${imei} AND "status" IN ('SOLD','RECEIPT_REVERSED','BUYBACK_REVERSED') RETURNING "id"`;
    if (!reused[0]) throw new DomainError('IMEI_TAKEN', 409, { imei });
    // SRS 14.3, ERD 8.19: owning the device again releases the earlier sale line.
    await tx.saleItem.updateMany({ where: { productUnitId: reused[0].id, releasedAt: null }, data: { releasedAt: new Date() } });
    await voidOnReacquisition(tx, userId, reused[0].id, imei, receiptId);
    return reused[0].id;
  }

  reverse(userId: string, key: string, receiptId: string, reason: string) {
    return this.idem.run({ actorKey: userId, scope: `purchase.reverse:${receiptId}`, key, payload: { reason } }, async (tx) => {
      const found = await tx.purchaseReceipt.findUnique({ where: { id: receiptId } });
      if (!found) throw new DomainError('NOT_FOUND', 404);
      const p = await this.locked(tx, found.purchaseId, 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED');
      const { count } = await tx.purchaseReceipt.updateMany({ where: { id: receiptId, reversedAt: null },
        data: { reversedAt: new Date(), reversedBy: userId, reversalReason: reason } });
      if (!count) throw new DomainError('RECEIPT_REVERSED_ALREADY', 409);

      const movements = await tx.stockMovement.findMany({ where: { sourceId: receiptId, movementType: 'PURCHASE_RECEIPT' },
        orderBy: [{ variantId: 'asc' }, { seq: 'asc' }] });
      for (const m of movements) {
        const { branchId, variantId, productUnitId } = m;
        if (!productUnitId) // lock first, so a concurrent withdrawal is either seen below or waits for us
          await tx.$queryRaw`SELECT 1 FROM "inventories" WHERE "branchId" = ${branchId}::uuid AND "variantId" = ${variantId}::uuid FOR UPDATE`;
        else await this.reverseUnit(tx, receiptId, productUnitId);
        const left = await tx.stockMovement.findFirst({ where: { branchId, variantId, productUnitId: productUnitId ?? undefined,
          seq: { gt: m.seq }, quantity: { lt: 0 }, movementType: { not: 'RECEIPT_REVERSAL' } } });
        if (left) throw new DomainError('RECEIPT_CONSUMED', 409);
        if (!productUnitId) {
          const q = m.quantity.toFixed(), cost = m.unitCostYER!.toFixed();
          const changed = await tx.$executeRaw`
            UPDATE "inventories" SET "quantity" = "quantity" - ${q}::numeric,
              "averageCostYER" = CASE WHEN "quantity" = ${q}::numeric THEN NULL ELSE
                greatest(round(("quantity" * "averageCostYER" - ${q}::numeric * ${cost}::numeric) / ("quantity" - ${q}::numeric), 2), 0) END
            WHERE "branchId" = ${branchId}::uuid AND "variantId" = ${variantId}::uuid AND "quantity" - ${q}::numeric >= "reservedQuantity"`;
          if (!changed) throw new DomainError('RECEIPT_CONSUMED', 409);
        }
        await tx.stockMovement.create({ data: { branchId, variantId, productUnitId, quantity: m.quantity.negated(),
          movementType: 'RECEIPT_REVERSAL', sourceType: 'PURCHASE_RECEIPT', sourceId: receiptId, performedBy: userId,
          reason, unitCostYER: m.unitCostYER } });
      }

      // A closed order stays closed; otherwise the status follows what is still received.
      const sums = await this.received(tx, p.id);
      const status = p.status === 'CLOSED' ? 'CLOSED' : sums.size === 0 ? 'ORDERED'
        : p.items.every((i) => sums.get(i.id)?.eq(i.quantity)) ? 'RECEIVED' : 'PARTIALLY_RECEIVED';
      await tx.purchase.update({ where: { id: p.id }, data: { status } });
      await restoreWarranties(tx, receiptId);
      await releaseExcess(tx, this.audit, userId, p.id, reason);
      await this.audit.record(tx, { userId, action: 'purchase.receipt.reverse', entityType: 'purchase_receipt', entityId: receiptId,
        after: { reason, status } });
      return { receiptId, status };
    });
  }

  /** The unit must still be in this receipt's ownership cycle and on the shelf. */
  private async reverseUnit(tx: Tx, receiptId: string, productUnitId: string) {
    const cycle = await tx.$queryRaw<{ id: string }[]>`
      SELECT a."id" FROM "product_unit_acquisitions" a JOIN "purchase_receipt_items" ri ON ri."id" = a."purchaseReceiptItemId"
      WHERE a."productUnitId" = ${productUnitId}::uuid AND ri."receiptId" = ${receiptId}::uuid AND a."endedAt" IS NULL`;
    // Claim the unit first: a concurrent sale or write-off then fails or makes this fail.
    const { count } = await tx.productUnit.updateMany({ where: { id: productUnitId, status: 'AVAILABLE' }, data: { status: 'RECEIPT_REVERSED' } });
    if (!cycle[0] || !count) throw new DomainError('RECEIPT_CONSUMED', 409);
    // Checked after the claim: a concurrent cost entry held the device lock and is visible now.
    const costs = await tx.unitCostAdjustment.findMany({ where: { acquisitionId: cycle[0].id } });
    if (costs.some((c) => c.type !== 'REVERSAL' && !costs.some((x) => x.reversesId === c.id))) throw new DomainError('UNIT_HAS_COSTS', 409);
    await tx.productUnitAcquisition.update({ where: { id: cycle[0].id }, data: { endedAt: new Date(), voidedAt: new Date() } });
    const earlier = await tx.$queryRaw<{ variantId: string }[]>`
      SELECT "variantId" FROM "product_unit_acquisitions"
      WHERE "productUnitId" = ${productUnitId}::uuid AND "voidedAt" IS NULL ORDER BY "acquiredAt" DESC LIMIT 1`;
    // It was sold before this receipt: put it back as it was.
    if (earlier[0]) {
      await tx.productUnit.update({ where: { id: productUnitId }, data: { status: 'SOLD', variantId: earlier[0].variantId } });
      // The earlier sale holds the device again; a cancelled sale stays released.
      await tx.$executeRaw`UPDATE "sale_items" SET "releasedAt" = NULL WHERE "id" = (
        SELECT i."id" FROM "sale_items" i JOIN "sales" s ON s."id" = i."saleId"
        WHERE i."productUnitId" = ${productUnitId}::uuid AND s."status" = 'COMPLETED' ORDER BY s."createdAt" DESC LIMIT 1)`;
    }
  }

  async list(status: string | undefined, page: number) {
    const rows = await this.prisma.purchase.findMany({ where: { status }, include: { supplier: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 50 });
    return rows.map((r) => ({ id: r.id, supplierId: r.supplierId, supplier: r.supplier.name, supplierInvoiceNumber: r.supplierInvoiceNumber, status: r.status,
      totalAmount: r.totalAmount.toFixed(), currencyCode: r.currencyCode, createdAt: r.createdAt }));
  }

  /** SRS 10.2: what is still owed, or the advance paid ahead of delivery. */
  private async settlement(id: string) {
    const { received, paid } = await purchaseBalance(this.prisma, id);
    return { paidAmount: paid.toFixed(), dueAmount: Prisma.Decimal.max(received.minus(paid), 0).toFixed(),
      advanceAmount: Prisma.Decimal.max(paid.minus(received), 0).toFixed() };
  }

  async get(id: string) {
    const p = await this.prisma.purchase.findUnique({ where: { id }, include: { supplier: true, items: { orderBy: { id: 'asc' } },
      receipts: { include: { items: true }, orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }] } } });
    if (!p) throw new DomainError('NOT_FOUND', 404);
    const variants = await this.prisma.productVariant.findMany({ where: { id: { in: p.items.map((i) => i.variantId) } }, include: { product: true } });
    const sums = await this.received(this.prisma, id);
    // SRS 10.2: what the shop owes is the value of what arrived, in the order currency.
    const receivedAmount = p.items.reduce((s, i) => s.plus(i.unitCost.times(sums.get(i.id) ?? 0)), zero());
    return {
      id, status: p.status, statusReason: p.statusReason, supplierId: p.supplierId, supplier: p.supplier.name,
      supplierInvoiceNumber: p.supplierInvoiceNumber, currencyCode: p.currencyCode, totalAmount: p.totalAmount.toFixed(),
      exchangeRate: p.exchangeRate?.toFixed() ?? null, totalAmountYER: p.totalAmountYER?.toFixed() ?? null,
      receivedAmount: receivedAmount.toFixed(), ...(await this.settlement(id)), createdAt: p.createdAt, orderedAt: p.orderedAt,
      items: p.items.map((i) => {
        const v = variants.find((x) => x.id === i.variantId)!;
        return { id: i.id, variantId: i.variantId, sku: v.sku, name: v.product.name, stockType: v.stockType,
          quantity: i.quantity.toFixed(), received: (sums.get(i.id) ?? zero()).toFixed(), unitCost: i.unitCost.toFixed() };
      }),
      receipts: p.receipts.map((r) => ({ id: r.id, receivedAt: r.receivedAt, exchangeRate: r.exchangeRate.toFixed(),
        reversedAt: r.reversedAt, reversalReason: r.reversalReason,
        items: r.items.map((x) => ({ purchaseItemId: x.purchaseItemId, quantity: x.receivedQuantity.toFixed() })) })),
    };
  }
}
