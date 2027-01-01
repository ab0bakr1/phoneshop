import { Inject, Injectable } from '@nestjs/common';
import { CURRENCY_DECIMALS, CurrencyCode, roundMoney, shopDateKey, toYER } from '@phoneshop/shared';
import { paidByInvoice, returnedByInvoice } from '../billing/invoices.service';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { lockRows, Tx } from '../common/transaction';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { StockService } from '../stock/stock.service';

export interface NewReturn { saleId: string; reason: string; items: { saleItemId: string; quantity: number }[] }
export interface Inspection { items: { id: string; itemCondition: string; restockDecision: 'RESTOCK' | 'DAMAGED' }[] }

const D = (v: string | number) => new Prisma.Decimal(v);
const OPEN = { in: ['REQUESTED', 'ACCEPTED'] };

@Injectable()
export class ReturnsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(SettingsService) private readonly settings: SettingsService,
              @Inject(StockService) private readonly stock: StockService) {}

  /** SRS 11.2. The sale row lock serializes every return operation on one sale. */
  create(userId: string, key: string, input: NewReturn) {
    return this.idem.run({ actorKey: userId, scope: 'return.create', key, payload: input }, async (tx) => {
      const { saleId, reason } = input;
      await lockRows(tx, 'sales', [saleId]);
      const sale = await tx.sale.findUnique({ where: { id: saleId } });
      if (!sale) throw new DomainError('NOT_FOUND', 404);
      if (sale.status !== 'COMPLETED') throw new DomainError('SALE_STATE', 409);
      const window = Number(await this.settings.get('returns.windowDays', tx));
      const age = (Date.parse(shopDateKey(new Date())) - Date.parse(shopDateKey(sale.completedAt ?? sale.createdAt))) / 86_400_000;
      if (window && age > window) throw new DomainError('RETURN_WINDOW', 409);
      const invoice = await tx.invoice.findFirstOrThrow({ where: { saleId, status: 'ISSUED' }, include: { items: true } });

      if (!input.items.length || new Set(input.items.map((i) => i.saleItemId)).size !== input.items.length)
        throw new DomainError('VALIDATION_FAILED', 400, { key: 'items' });
      const items = [];
      for (const { saleItemId, quantity } of input.items) {
        const item = await tx.saleItem.findFirst({ where: { id: saleItemId, saleId } });
        const billed = invoice.items.find((i) => i.saleItemId === saleItemId);
        if (!item || !billed) throw new DomainError('NOT_FOUND', 404);
        // SRS 14.3: a released device was bought back or received again.
        if (item.productUnitId && item.releasedAt) throw new DomainError('RETURN_QUANTITY', 409, { saleItemId });
        const taken = await tx.salesReturnItem.aggregate({ _sum: { quantity: true },
          where: { saleItemId, salesReturn: { status: OPEN } } });
        if (!Number.isInteger(quantity) || quantity < 1 || item.quantity.lt(D(quantity).plus(taken._sum.quantity ?? 0)))
          throw new DomainError('RETURN_QUANTITY', 409, { saleItemId });
        items.push({ saleItemId, invoiceItemId: billed.id, quantity });
      }
      const row = await tx.salesReturn.create({ data: { saleId, invoiceId: invoice.id, reason, createdBy: userId,
        currencyCode: invoice.currencyCode, items: { create: items } } });
      await this.audit.record(tx, { userId, action: 'return.create', entityType: 'sales_return', entityId: row.id, after: input });
      return { id: row.id, status: row.status };
    });
  }

  private async open(tx: Tx, id: string) {
    const found = await tx.salesReturn.findUnique({ where: { id } });
    if (!found) throw new DomainError('NOT_FOUND', 404);
    await lockRows(tx, 'sales', [found.saleId]);
    const row = await tx.salesReturn.findUniqueOrThrow({ where: { id }, include: { items: true } });
    if (row.status !== 'REQUESTED') throw new DomainError('RETURN_STATE', 409, { status: row.status });
    return row;
  }

  private close(userId: string, key: string, id: string, status: 'REJECTED' | 'CANCELLED', reason: string) {
    return this.idem.run({ actorKey: userId, scope: `return.${status}:${id}`, key, payload: { reason } }, async (tx) => {
      await this.open(tx, id);
      await tx.salesReturn.update({ where: { id }, data: { status, closedBy: userId, closedAt: new Date(), closeReason: reason } });
      await this.audit.record(tx, { userId, action: `return.${status.toLowerCase()}`, entityType: 'sales_return', entityId: id, after: { reason } });
      return { id, status };
    });
  }
  reject(userId: string, key: string, id: string, reason: string) { return this.close(userId, key, id, 'REJECTED', reason); }
  cancel(userId: string, key: string, id: string, reason: string) { return this.close(userId, key, id, 'CANCELLED', reason); }

  /** Inspection result, stock, invoice balance and refunds commit together (SRS 11.2, 14.11). */
  accept(userId: string, key: string, id: string, input: Inspection) {
    return this.idem.run({ actorKey: userId, scope: `return.accept:${id}`, key, payload: input }, async (tx) => {
      const row = await this.open(tx, id);
      const decisions = new Map(input.items.map((i) => [i.id, i]));
      if (decisions.size !== row.items.length || input.items.length !== row.items.length || row.items.some((i) => !decisions.has(i.id)))
        throw new DomainError('VALIDATION_FAILED', 400, { key: 'items' });

      // Same lock order as billing: payments, then the invoice.
      const linked = await tx.paymentAllocation.findMany({ where: { invoiceId: row.invoiceId, reversedAt: null } });
      await lockRows(tx, 'payments', linked.map((a) => a.paymentId));
      await lockRows(tx, 'invoices', [row.invoiceId]);
      const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: row.invoiceId }, include: { items: true } });
      if (invoice.status !== 'ISSUED') throw new DomainError('INVOICE_STATE', 409);
      const sale = await tx.sale.findUniqueOrThrow({ where: { id: row.saleId } });
      const currency = row.currencyCode as CurrencyCode;

      const saleItems = await tx.saleItem.findMany({ where: { id: { in: row.items.map((i) => i.saleItemId) } },
        orderBy: [{ variantId: 'asc' }, { productUnitId: 'asc' }] });
      let total = D(0);
      for (const item of saleItems) {
        const line = row.items.find((i) => i.saleItemId === item.id)!;
        const { itemCondition, restockDecision } = decisions.get(line.id)!;
        const before = (await tx.salesReturnItem.aggregate({ _sum: { quantity: true },
          where: { saleItemId: item.id, salesReturn: { status: 'ACCEPTED' } } }))._sum.quantity ?? D(0);
        const after = before.plus(line.quantity);
        if (after.gt(item.quantity)) throw new DomainError('RETURN_QUANTITY', 409, { saleItemId: item.id });

        // Cumulative rounding: the parts always add up to the line total exactly.
        const lineTotal = invoice.items.find((i) => i.id === line.invoiceItemId)!.lineTotal;
        const upTo = (q: Prisma.Decimal) => D(roundMoney(lineTotal.times(q).div(item.quantity).toFixed(), currency).toFixed());
        const amount = upTo(after).minus(upTo(before));
        total = total.plus(amount);
        await tx.salesReturnItem.update({ where: { id: line.id }, data: { itemCondition, restockDecision, amount } });
        await this.takeBack(tx, userId, sale.branchId, id, row.reason, item, line.quantity, restockDecision);
        if (after.eq(item.quantity)) await tx.warranty.updateMany({ where: { saleItemId: item.id, voidedAt: null },
          data: { voidedAt: new Date(), voidedBy: userId, voidReason: row.reason } });
      }

      await tx.salesReturn.update({ where: { id }, data: { status: 'ACCEPTED', inspectedBy: userId, inspectedAt: new Date(),
        totalAmount: total, exchangeRate: invoice.exchangeRate,
        totalAmountYER: toYER(total.toFixed(), currency, invoice.exchangeRate.toFixed()).toFixed() } });
      const refunds = await this.releaseExcess(tx, userId, invoice, id, row.reason);
      await this.audit.record(tx, { userId, action: 'return.accept', entityType: 'sales_return', entityId: id,
        after: { ...input, total: total.toFixed(), refunds } });
      return { id, status: 'ACCEPTED', totalAmount: total.toFixed(), refunds };
    });
  }

  private async takeBack(tx: Tx, userId: string, branchId: string, returnId: string, reason: string,
    item: Prisma.SaleItemGetPayload<object>, quantity: Prisma.Decimal, decision: 'RESTOCK' | 'DAMAGED') {
    const { variantId, productUnitId } = item;
    // Returns exist only for completed sales, whose lines all have a cost.
    const unitCostSnapshot = item.unitCostSnapshot!;
    const move = (movementType: string, q: Prisma.Decimal) => tx.stockMovement.create({ data: { branchId, variantId, productUnitId,
      quantity: q, movementType, sourceType: 'SALES_RETURN', sourceId: returnId, performedBy: userId, reason,
      unitCostYER: unitCostSnapshot } });
    if (productUnitId) {
      // A damaged device is written off; an approved stock adjustment can bring it back.
      const { count } = item.releasedAt ? { count: 0 } : await tx.productUnit.updateMany({
        where: { id: productUnitId, status: 'SOLD' }, data: { status: decision === 'RESTOCK' ? 'AVAILABLE' : 'WRITTEN_OFF' } });
      const cycle = await tx.productUnitAcquisition.findFirst({ where: { productUnitId, voidedAt: null }, orderBy: { acquiredAt: 'desc' } });
      if (!count || !cycle) throw new DomainError('SALE_STATE', 409);
      await tx.productUnitAcquisition.update({ where: { id: cycle.id }, data: { endedAt: null } });
      await tx.saleItem.update({ where: { id: item.id }, data: { releasedAt: new Date() } });
      await move('SALE_RETURN', quantity);
      if (decision === 'DAMAGED') await move('RETURN_DAMAGED', quantity.negated());
    } else if (decision === 'RESTOCK') {
      await this.stock.addQuantity(tx, branchId, variantId, quantity.toNumber(), unitCostSnapshot.toFixed());
      await move('SALE_RETURN', quantity);
    }
  }

  /**
   * SRS 11.2: the return lowers the debt first. Money above what is still owed is taken off the newest
   * payments, at the rate of the original allocation, and becomes a pending refund per payment.
   */
  private async releaseExcess(tx: Tx, userId: string, invoice: { id: string; totalAmount: Prisma.Decimal }, returnId: string, reason: string) {
    const paid = (await paidByInvoice(tx, [invoice.id])).get(invoice.id) ?? D(0);
    const returned = (await returnedByInvoice(tx, [invoice.id])).get(invoice.id) ?? D(0);
    let excess = paid.minus(invoice.totalAmount.minus(returned));
    const allocations = await tx.paymentAllocation.findMany({
      where: { invoiceId: invoice.id, reversedAt: null, invoiceCurrencyAmount: { not: null } }, include: { payment: true },
      orderBy: [{ payment: { paidAt: 'desc' } }, { createdAt: 'desc' }, { id: 'asc' }] });
    const owed = new Map<string, { amount: Prisma.Decimal; currencyCode: string }>();
    for (const a of allocations) {
      if (excess.lte(0)) break;
      const settled = a.invoiceCurrencyAmount!;
      const part = Prisma.Decimal.min(excess, settled);
      // Rounded down on a partial release, so what stays on the invoice is never left without money behind it.
      const money = part.eq(settled) ? a.allocatedAmount : a.allocatedAmount.times(part).div(settled)
        .toDecimalPlaces(CURRENCY_DECIMALS[a.payment.currencyCode as CurrencyCode], Prisma.Decimal.ROUND_DOWN);
      if (money.lte(0)) continue;
      excess = excess.minus(part);
      await tx.paymentAllocation.update({ where: { id: a.id }, data: { reversedAt: new Date(), reversedBy: userId, reversalReason: reason } });
      if (part.lt(settled)) await tx.paymentAllocation.create({ data: { paymentId: a.paymentId, invoiceId: invoice.id,
        allocatedAmount: a.allocatedAmount.minus(money), invoiceCurrencyAmount: settled.minus(part), exchangeRate: a.exchangeRate } });
      const sum = owed.get(a.paymentId)?.amount.plus(money) ?? money;
      owed.set(a.paymentId, { amount: sum, currencyCode: a.payment.currencyCode });
    }
    for (const [paymentId, r] of owed)
      await tx.refund.create({ data: { paymentId, salesReturnId: returnId, reason, createdBy: userId, ...r } });
    return [...owed].map(([paymentId, r]) => ({ paymentId, amount: r.amount.toFixed(), currencyCode: r.currencyCode }));
  }

  list(status: string | undefined, page: number) {
    return this.prisma.salesReturn.findMany({ where: { status }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: (page - 1) * 50, take: 50 });
  }

  /** No cost here: inspectors and sellers do not hold cost.view (SRS 6.3). */
  async get(id: string) {
    const row = await this.prisma.salesReturn.findUnique({ where: { id }, include: { items: true } });
    if (!row) throw new DomainError('NOT_FOUND', 404);
    const billed = await this.prisma.invoiceItem.findMany({ where: { id: { in: row.items.map((i) => i.invoiceItemId) } } });
    const invoice = await this.prisma.invoice.findUniqueOrThrow({ where: { id: row.invoiceId } });
    const refunds = await this.prisma.refund.findMany({ where: { salesReturnId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return { ...row, invoiceNumber: invoice.invoiceNumber, refunds,
      items: row.items.map((i) => ({ ...i, description: billed.find((b) => b.id === i.invoiceItemId)?.description })) };
  }
}
