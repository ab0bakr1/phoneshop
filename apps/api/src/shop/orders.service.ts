import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { CurrencyCode, parseAmount, roundMoney } from '@phoneshop/shared';
import { randomUUID } from 'node:crypto';
import { InvoiceLine, InvoicesService, paidByInvoice } from '../billing/invoices.service';
import { PaymentsService } from '../billing/payments.service';
import { isUniqueViolation } from '../catalog/price';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { inTransaction, lockRows, Tx } from '../common/transaction';
import { customerGroupIds } from '../customers/customer-group';
import { deviceCostYER } from '../finance/device-costs.service';
import { AttachmentsService } from '../files/attachments.service';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { StockService } from '../stock/stock.service';
import { ONLINE_TYPES, ShopCatalogService } from './catalog.service';
import { customerOf } from './customer';

export interface NewOrder {
  channel: 'WEBSITE' | 'MOBILE_APP';
  fulfillmentMethod: 'PICKUP' | 'DELIVERY';
  paymentMethod: 'CASH' | 'CASH_ON_DELIVERY' | 'BANK_TRANSFER';
  items: { variantId: string; quantity: number }[];
  delivery?: { recipientName: string; recipientPhone: string; address: string };
}
export interface Transfer {
  bankAccountId: string; transactionReference: string; transferredAt: string; currencyCode: CurrencyCode; amount: string;
}
export const MAX_PENDING_ORDERS = 3;

const D = (v: string | number | Prisma.Decimal) => new Prisma.Decimal(v);
const invalid = (key: string) => new DomainError('VALIDATION_FAILED', 400, { key });
const state = (status?: string) => new DomainError('ORDER_STATE', 409, { status });
type Sale = Prisma.SaleGetPayload<object>;

/**
 * Online orders (SRS 5.3, 6.1, 6.4). Stock is reserved at order time, invoiced at confirmation
 * and deducted when the goods leave. Every change runs under the sale's row lock.
 */
@Injectable()
export class OrdersService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private readonly log = new Logger(OrdersService.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(SettingsService) private readonly settings: SettingsService,
              @Inject(StockService) private readonly stock: StockService,
              @Inject(InvoicesService) private readonly invoices: InvoicesService,
              @Inject(PaymentsService) private readonly payments: PaymentsService,
              @Inject(AttachmentsService) private readonly files: AttachmentsService,
              @Inject(ShopCatalogService) private readonly catalog: ShopCatalogService) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.expireDue().catch((e) => this.log.error(e)), 60_000);
    this.timer.unref();
  }
  onModuleDestroy() { clearInterval(this.timer); }

  // ---- customer ----

  create(userId: string, key: string, input: NewOrder) {
    return this.idem.run({ actorKey: userId, scope: 'shop.order', key, payload: input }, async (tx) => {
      const { customerId, user } = await customerOf(tx, userId);
      const delivery = input.fulfillmentMethod === 'DELIVERY';
      if (input.paymentMethod === (delivery ? 'CASH' : 'CASH_ON_DELIVERY')) throw invalid('paymentMethod');
      if (delivery !== !!input.delivery) throw invalid('delivery');
      if (!input.items.length || new Set(input.items.map((i) => i.variantId)).size !== input.items.length) throw invalid('items');

      // The lock makes the pending limit hold under concurrent orders.
      await lockRows(tx, 'customers', [customerId]);
      const pending = await tx.sale.count({ where: { customerId: { in: await customerGroupIds(tx, customerId) },
        status: 'PENDING_CONFIRMATION' } });
      if (pending >= MAX_PENDING_ORDERS) throw new DomainError('ORDER_LIMIT', 409);

      const { id: branchId } = await tx.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
      const taxRate = D(await this.settings.get('tax.ratePercent', tx));
      const lines: { id: string; variantId: string; productUnitId: string | null; quantity: number;
        unitPrice: Prisma.Decimal; taxAmount: Prisma.Decimal }[] = [];
      // Fixed order, so two carts with the same goods cannot deadlock.
      for (const { variantId, quantity } of [...input.items].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) throw invalid('quantity');
        const v = await tx.productVariant.findUnique({ where: { id: variantId }, include: { product: true } });
        if (!v || !ONLINE_TYPES.includes(v.product.productType)) throw new DomainError('NOT_FOUND', 404);
        if (!v.isActive || !v.product.isActive) throw new DomainError('ITEM_INACTIVE', 409);
        const unitPrice = await this.catalog.priceYER(tx, v.salePrice, v.currencyCode);
        const line = (productUnitId: string | null, q: number) => lines.push({ id: randomUUID(), variantId, productUnitId, quantity: q,
          unitPrice, taxAmount: D(roundMoney(unitPrice.times(q).times(taxRate).div(100).toFixed(), 'YER').toFixed()) });
        const short = () => new DomainError('STOCK_UNAVAILABLE', 409, { variantId });
        if (v.stockType === 'SERIALIZED') {
          for (let n = 0; n < quantity; n++) {
            // SRS 5.3, 14.4: oldest first; a row another order is taking is skipped, never shared.
            const rows = await tx.$queryRaw<{ id: string }[]>`
              UPDATE "product_units" SET "status" = 'RESERVED' WHERE "id" = (
                SELECT u."id" FROM "product_units" u
                JOIN "product_unit_acquisitions" a ON a."productUnitId" = u."id" AND a."endedAt" IS NULL
                WHERE u."variantId" = ${variantId}::uuid AND u."branchId" = ${branchId}::uuid AND u."status" = 'AVAILABLE'
                ORDER BY a."acquiredAt", u."id" LIMIT 1 FOR UPDATE OF u SKIP LOCKED) RETURNING "id"`;
            if (!rows[0]) throw short();
            line(rows[0].id, 1);
          }
        } else {
          const count = await tx.$executeRaw`
            UPDATE "inventories" SET "reservedQuantity" = "reservedQuantity" + ${quantity}::int
            WHERE "branchId" = ${branchId}::uuid AND "variantId" = ${variantId}::uuid
              AND "quantity" - "reservedQuantity" >= ${quantity}::int`;
          if (!count) throw short();
          line(null, quantity);
        }
      }

      const fee = D(delivery ? await this.settings.get('delivery.feeYER', tx) : 0);
      const taxTotal = lines.reduce((s, l) => s.plus(l.taxAmount), D(0));
      const total = lines.reduce((s, l) => s.plus(l.unitPrice.times(l.quantity)), D(0)).plus(taxTotal).plus(fee);
      const id = randomUUID();
      await tx.sale.create({ data: { id, branchId, customerId, createdBy: userId, channel: input.channel,
        fulfillmentMethod: input.fulfillmentMethod, paymentMethod: input.paymentMethod, status: 'PENDING_CONFIRMATION',
        currencyCode: 'YER', discountTotal: 0, taxTotal, deliveryFee: fee, totalAmount: total, exchangeRate: 1,
        totalAmountYER: total, customerNameSnapshot: user.fullName, customerPhoneSnapshot: user.phoneNormalized } });
      await tx.saleItem.createMany({ data: lines.map((l) => ({ id: l.id, saleId: id, variantId: l.variantId,
        productUnitId: l.productUnitId, quantity: l.quantity, unitPrice: l.unitPrice, discountAmount: 0, taxRate, taxAmount: l.taxAmount })) });
      const hours = Number(await this.settings.get('reservation.ttlHours', tx));
      await tx.stockReservation.create({ data: { saleId: id, expiresAt: new Date(Date.now() + hours * 3_600_000),
        items: { create: lines.map((l) => ({ variantId: l.variantId, productUnitId: l.productUnitId, quantity: l.quantity })) } } });
      if (input.delivery) await tx.saleDelivery.create({ data: { saleId: id, recipientName: input.delivery.recipientName,
        recipientPhone: input.delivery.recipientPhone, addressSnapshot: input.delivery.address } });
      await this.audit.record(tx, { userId, action: 'order.create', entityType: 'sale', entityId: id, after: input });
      return { id, totalAmount: total.toFixed() };
    });
  }

  /** Someone else's order answers like a missing one. */
  private async owned(tx: Tx, userId: string, id: string) {
    const { customerId } = await customerOf(tx, userId);
    const ids = await customerGroupIds(tx, customerId);
    const sale = await tx.sale.findFirst({ where: { id, customerId: { in: ids }, channel: { not: 'STORE' } } });
    if (!sale) throw new DomainError('NOT_FOUND', 404);
    return sale;
  }

  async mine(userId: string, page: number) {
    const { customerId } = await customerOf(this.prisma, userId);
    const rows = await this.prisma.sale.findMany({
      where: { customerId: { in: await customerGroupIds(this.prisma, customerId) }, channel: { not: 'STORE' } },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * 20, take: 20 });
    return rows.map((s) => ({ id: s.id, status: s.status, createdAt: s.createdAt, totalAmount: s.totalAmount.toFixed(),
      fulfillmentMethod: s.fulfillmentMethod }));
  }

  async getMine(userId: string, id: string) {
    await this.owned(this.prisma, userId, id);
    return this.view(id);
  }

  cancelMine(userId: string, key: string, id: string) {
    return this.change(userId, 'order.cancel', key, id, {}, async (tx, sale) => {
      await this.owned(tx, userId, id);
      if (sale.status !== 'PENDING_CONFIRMATION') throw state(sale.status);
      return this.cancelIn(tx, userId, sale, 'cancelled by the customer');
    });
  }

  /** SRS 7.2: records a claim only. It counts after an employee verifies the proof. */
  async transfer(userId: string, key: string, id: string, input: Transfer) {
    try {
      return await this.change(userId, 'order.transfer', key, id, input, async (tx, sale) => {
        await this.owned(tx, userId, id);
        if (sale.status !== 'CONFIRMED' || sale.paymentMethod !== 'BANK_TRANSFER') throw state(sale.status);
        const invoice = await this.invoiceOf(tx, id);
        if ((await this.paid(tx, invoice.id)).gte(invoice.totalAmount)) throw state(sale.status);
        if (await tx.paymentAllocation.count({ where: { invoiceId: invoice.id, reversedAt: null, payment: { status: 'PENDING' } } }))
          throw new DomainError('TRANSFER_PENDING', 409);
        const amount = parseAmount(input.amount, input.currencyCode);
        if (!amount) throw invalid('amount');
        const { amount: _, currencyCode, ...transfer } = input;
        const payment = await this.payments.recordIn(tx, userId, { method: 'BANK_TRANSFER', currencyCode, amount,
          allocations: [{ invoiceId: invoice.id, amount }], transfer });
        return { paymentId: payment.id, status: payment.status };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('TRANSFER_REFERENCE_TAKEN', 409);
      throw e;
    }
  }

  async proof(userId: string, key: string, id: string, paymentId: string, data: Buffer, name: string) {
    await this.owned(this.prisma, userId, id);
    const payment = await this.prisma.payment.findFirst({ where: { id: paymentId, createdBy: userId, status: 'PENDING',
      allocations: { some: { invoice: { saleId: id } } } } });
    if (!payment) throw new DomainError('NOT_FOUND', 404);
    // Ownership is checked above; the file rules (type, size, one proof) stay in one place.
    return this.files.upload(userId, new Set(['payments.record_cash']), key, 'PAYMENT_PROOF', paymentId, data, name);
  }

  bankAccounts(userId: string) {
    return customerOf(this.prisma, userId).then(() => this.prisma.bankAccount.findMany({ where: { isActive: true },
      select: { id: true, bankName: true, accountName: true, accountNumber: true } }));
  }

  // ---- staff ----

  async list(status: string | undefined, page: number) {
    const rows = await this.prisma.sale.findMany({ where: { channel: { not: 'STORE' }, status },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 50 });
    return rows.map((s) => ({ id: s.id, status: s.status, createdAt: s.createdAt, totalAmount: s.totalAmount.toFixed(),
      fulfillmentMethod: s.fulfillmentMethod, paymentMethod: s.paymentMethod, customerName: s.customerNameSnapshot,
      customerPhone: s.customerPhoneSnapshot }));
  }

  async get(id: string) {
    if (!(await this.prisma.sale.findFirst({ where: { id, channel: { not: 'STORE' } } }))) throw new DomainError('NOT_FOUND', 404);
    return this.view(id);
  }

  confirm(userId: string, key: string, id: string) {
    return this.change(userId, 'order.confirm', key, id, {}, async (tx, sale) => {
      if (sale.status !== 'PENDING_CONFIRMATION') throw state(sale.status);
      const reservation = await tx.stockReservation.findUniqueOrThrow({ where: { saleId: id } });
      if (reservation.expiresAt <= new Date()) throw new DomainError('ORDER_EXPIRED', 409);
      const items = await tx.saleItem.findMany({ where: { saleId: id }, orderBy: [{ variantId: 'asc' }, { id: 'asc' }] });
      const variants = await tx.productVariant.findMany({ where: { id: { in: items.map((i) => i.variantId) } }, include: { product: true } });
      const lines: InvoiceLine[] = items.map((i) => ({ itemType: 'PRODUCT', saleItemId: i.id, quantity: i.quantity.toNumber(),
        description: variants.find((v) => v.id === i.variantId)!.product.name, unitPrice: i.unitPrice.toFixed(), taxRate: i.taxRate.toFixed() }));
      if (sale.deliveryFee.gt(0)) lines.push({ itemType: 'DELIVERY_FEE', quantity: 1, description: 'رسوم التوصيل',
        unitPrice: sale.deliveryFee.toFixed(), taxable: false });
      const customer = await tx.customer.findUniqueOrThrow({ where: { id: sale.customerId! } });
      const { id: invoiceId, invoiceNumber } = await this.invoices.issue(tx, userId,
        { source: { saleId: id }, customerId: customer.mergedIntoCustomerId ?? customer.id, currencyCode: 'YER', items: lines });
      const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      // The customer pays what the order showed, or nothing is confirmed.
      if (!invoice.totalAmount.eq(sale.totalAmount)) throw new Error(`order ${id}: invoice total differs`);
      await tx.sale.update({ where: { id }, data: { status: 'CONFIRMED', confirmedAt: new Date(), confirmedBy: userId } });
      return { id, invoiceId, invoiceNumber };
    });
  }

  dispatch(userId: string, key: string, id: string) {
    return this.change(userId, 'order.dispatch', key, id, {}, async (tx, sale) => {
      const d = await tx.saleDelivery.findUnique({ where: { saleId: id } });
      if (sale.status !== 'CONFIRMED' || !d || !['PENDING', 'FAILED'].includes(d.status)) throw state(d?.status ?? sale.status);
      if (sale.paymentMethod === 'BANK_TRANSFER') await this.assertPaid(tx, id);
      await this.consume(tx, userId, sale);
      await tx.saleDelivery.update({ where: { saleId: id }, data: { status: 'OUT_FOR_DELIVERY' } });
      return { id, deliveryStatus: 'OUT_FOR_DELIVERY' };
    });
  }

  deliveryFailed(userId: string, key: string, id: string, reason: string) {
    return this.change(userId, 'order.delivery-failed', key, id, { reason }, async (tx, sale) => {
      const d = await tx.saleDelivery.findUnique({ where: { saleId: id } });
      if (sale.status !== 'CONFIRMED' || d?.status !== 'OUT_FOR_DELIVERY') throw state(d?.status ?? sale.status);
      await this.takeBack(tx, userId, sale, reason);
      await tx.saleDelivery.update({ where: { saleId: id }, data: { status: 'FAILED', notes: reason } });
      return { id, deliveryStatus: 'FAILED' };
    });
  }

  /** Handover to the customer: at the counter, or at the door. */
  complete(userId: string, permissions: Set<string>, key: string, id: string, input: { cashCollected: boolean }) {
    return this.change(userId, 'order.complete', key, id, input, async (tx, sale) => {
      if (sale.status !== 'CONFIRMED') throw state(sale.status);
      const delivery = sale.fulfillmentMethod === 'DELIVERY';
      const d = delivery ? await tx.saleDelivery.findUniqueOrThrow({ where: { saleId: id } }) : null;
      if (d && d.status !== 'OUT_FOR_DELIVERY') throw state(d.status);
      const invoice = await this.invoiceOf(tx, id);
      const remaining = invoice.totalAmount.minus(await this.paid(tx, invoice.id));
      if (input.cashCollected && sale.paymentMethod !== 'BANK_TRANSFER' && remaining.gt(0)) {
        if (!permissions.has('payments.record_cash')) throw new DomainError('FORBIDDEN', 403);
        const amount = remaining.toFixed();
        await this.payments.recordIn(tx, userId, { method: delivery ? 'CASH_ON_DELIVERY' : 'CASH', currencyCode: 'YER',
          amount, allocations: [{ invoiceId: invoice.id, amount }] });
      }
      await this.assertPaid(tx, id);
      if (!delivery) await this.consume(tx, userId, sale);
      const now = new Date();
      if (d) await tx.saleDelivery.update({ where: { saleId: id }, data: { status: 'DELIVERED', deliveredBy: userId, deliveredAt: now } });
      await tx.sale.update({ where: { id }, data: { status: 'COMPLETED', completedAt: now } });
      // SRS 11.1: the warranty starts at the actual handover.
      const days = Number(await this.settings.get('warranty.productDays', tx));
      if (days) {
        const terms = await this.settings.get('warranty.productTerms', tx);
        const exclusions = await this.settings.get('warranty.productExclusions', tx);
        const items = await tx.saleItem.findMany({ where: { saleId: id } });
        await tx.warranty.createMany({ data: items.map((i) => ({ warrantyType: 'PRODUCT', saleItemId: i.id, startsAt: now,
          endsAt: new Date(now.getTime() + days * 86_400_000), terms, exclusions })) });
      }
      return { id, status: 'COMPLETED' };
    });
  }

  /** A confirmed order has an invoice, so cancelling it needs the invoice permission too. */
  cancel(userId: string, permissions: Set<string>, key: string, id: string, reason: string) {
    return this.change(userId, 'order.cancel', key, id, { reason }, async (tx, sale) => {
      if (!['PENDING_CONFIRMATION', 'CONFIRMED'].includes(sale.status)) throw state(sale.status);
      if (sale.status === 'CONFIRMED' && !permissions.has('invoices.cancel')) throw new DomainError('FORBIDDEN', 403);
      const d = await tx.saleDelivery.findUnique({ where: { saleId: id } });
      if (d?.status === 'OUT_FOR_DELIVERY') throw state(d.status);
      return this.cancelIn(tx, userId, sale, reason);
    });
  }

  /** SRS 5.3: releases unconfirmed orders past their time. Safe to run concurrently. */
  async expireDue(now = new Date()) {
    const due = await this.prisma.stockReservation.findMany({ where: { status: 'ACTIVE', expiresAt: { lte: now } },
      select: { saleId: true }, take: 500 });
    const open = await this.prisma.sale.findMany({ where: { id: { in: due.map((r) => r.saleId) }, status: 'PENDING_CONFIRMATION' },
      select: { id: true } });
    let expired = 0;
    for (const { id } of open) {
      expired += await inTransaction(this.prisma, async (tx) => {
        await lockRows(tx, 'sales', [id]);
        const sale = await tx.sale.findUniqueOrThrow({ where: { id } });
        if (sale.status !== 'PENDING_CONFIRMATION') return 0;
        await this.release(tx, sale, 'EXPIRED');
        await tx.sale.update({ where: { id }, data: { status: 'EXPIRED' } });
        await this.audit.record(tx, { userId: sale.createdBy, action: 'order.expire', entityType: 'sale', entityId: id });
        return 1;
      });
    }
    return expired;
  }

  // ---- shared ----

  private change<T>(userId: string, action: string, key: string, id: string, payload: unknown, work: (tx: Tx, sale: Sale) => Promise<T>) {
    return this.idem.run({ actorKey: userId, scope: `${action}:${id}`, key, payload }, async (tx) => {
      await lockRows(tx, 'sales', [id]);
      const sale = await tx.sale.findUnique({ where: { id } });
      if (!sale || sale.channel === 'STORE') throw new DomainError('NOT_FOUND', 404);
      const result = await work(tx, sale);
      await this.audit.record(tx, { userId, action, entityType: 'sale', entityId: id, after: payload as object });
      return result;
    });
  }

  private async cancelIn(tx: Tx, userId: string, sale: Sale, reason: string) {
    await this.release(tx, sale, 'RELEASED');
    const invoice = await tx.invoice.findFirst({ where: { saleId: sale.id, status: 'ISSUED' } });
    // Money already received stays as credit on its payment (SRS 7.3).
    if (invoice) await this.invoices.cancelIn(tx, userId, invoice.id, reason);
    await tx.sale.update({ where: { id: sale.id }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: userId,
      cancellationReason: reason } });
    return { id: sale.id, status: 'CANCELLED' };
  }

  private items(tx: Tx, saleId: string) {
    return tx.saleItem.findMany({ where: { saleId }, orderBy: [{ variantId: 'asc' }, { id: 'asc' }] });
  }

  private async invoiceOf(tx: Tx, saleId: string) {
    const invoice = await tx.invoice.findFirstOrThrow({ where: { saleId, status: 'ISSUED' } });
    await lockRows(tx, 'invoices', [invoice.id]);
    return invoice;
  }

  private async paid(tx: Tx, invoiceId: string) {
    return (await paidByInvoice(tx, [invoiceId])).get(invoiceId) ?? D(0);
  }

  private async assertPaid(tx: Tx, saleId: string) {
    const invoice = await this.invoiceOf(tx, saleId);
    if ((await this.paid(tx, invoice.id)).lt(invoice.totalAmount)) throw new DomainError('ORDER_UNPAID', 409);
  }

  /** Reserved goods leave the shop; the cost is fixed now (SRS 5.4). */
  private async consume(tx: Tx, userId: string, sale: Sale) {
    for (const i of await this.items(tx, sale.id)) {
      const { variantId, productUnitId } = i;
      const q = i.quantity.toNumber();
      let cost: Prisma.Decimal;
      if (productUnitId) {
        const { count } = await tx.productUnit.updateMany({ where: { id: productUnitId, status: 'RESERVED' }, data: { status: 'SOLD' } });
        const cycle = await tx.productUnitAcquisition.findFirst({ where: { productUnitId, endedAt: null } });
        if (!count || !cycle) throw new DomainError('STOCK_UNAVAILABLE', 409, { productUnitId });
        cost = await deviceCostYER(tx, cycle.id);
        await tx.productUnitAcquisition.update({ where: { id: cycle.id }, data: { endedAt: new Date() } });
      } else {
        const rows = await tx.$queryRaw<{ cost: string | null }[]>`
          UPDATE "inventories" SET "quantity" = "quantity" - ${q}::int, "reservedQuantity" = "reservedQuantity" - ${q}::int
          WHERE "branchId" = ${sale.branchId}::uuid AND "variantId" = ${variantId}::uuid
            AND "reservedQuantity" >= ${q}::int AND "quantity" >= ${q}::int
          RETURNING "averageCostYER"::text AS cost`;
        if (!rows[0]) throw new DomainError('STOCK_UNAVAILABLE', 409, { variantId });
        if (rows[0].cost === null) throw new DomainError('COST_REQUIRED', 400);
        cost = D(rows[0].cost);
      }
      await tx.saleItem.update({ where: { id: i.id }, data: { unitCostSnapshot: cost } });
      await tx.stockMovement.create({ data: { branchId: sale.branchId, variantId, productUnitId, quantity: -q, movementType: 'SALE',
        sourceType: 'SALE', sourceId: sale.id, performedBy: userId, reason: 'online order', unitCostYER: cost } });
    }
    await tx.stockReservation.update({ where: { saleId: sale.id }, data: { status: 'CONSUMED' } });
  }

  /** A failed delivery: the goods are in the shop again and still held for this order. */
  private async takeBack(tx: Tx, userId: string, sale: Sale, reason: string) {
    for (const i of await this.items(tx, sale.id)) {
      const { variantId, productUnitId } = i;
      const q = i.quantity.toNumber(), cost = i.unitCostSnapshot!;
      if (productUnitId) {
        const { count } = await tx.productUnit.updateMany({ where: { id: productUnitId, status: 'SOLD' }, data: { status: 'RESERVED' } });
        const cycle = await tx.productUnitAcquisition.findFirst({ where: { productUnitId, voidedAt: null }, orderBy: { acquiredAt: 'desc' } });
        if (!count || !cycle || i.releasedAt) throw state(sale.status);
        await tx.productUnitAcquisition.update({ where: { id: cycle.id }, data: { endedAt: null } });
      } else {
        await this.stock.addQuantity(tx, sale.branchId, variantId, q, cost.toFixed());
        await tx.$executeRaw`UPDATE "inventories" SET "reservedQuantity" = "reservedQuantity" + ${q}::int
          WHERE "branchId" = ${sale.branchId}::uuid AND "variantId" = ${variantId}::uuid`;
      }
      await tx.saleItem.update({ where: { id: i.id }, data: { unitCostSnapshot: null } });
      await tx.stockMovement.create({ data: { branchId: sale.branchId, variantId, productUnitId, quantity: q, movementType: 'DELIVERY_RETURN',
        sourceType: 'SALE', sourceId: sale.id, performedBy: userId, reason, unitCostYER: cost } });
    }
    await tx.stockReservation.update({ where: { saleId: sale.id }, data: { status: 'ACTIVE' } });
  }

  /** Frees a reservation whose goods never left. */
  private async release(tx: Tx, sale: Sale, status: 'RELEASED' | 'EXPIRED') {
    for (const i of await this.items(tx, sale.id)) {
      const q = i.quantity.toNumber();
      if (i.productUnitId) {
        const { count } = await tx.productUnit.updateMany({ where: { id: i.productUnitId, status: 'RESERVED' }, data: { status: 'AVAILABLE' } });
        if (!count) throw state(sale.status);
      } else await tx.$executeRaw`UPDATE "inventories" SET "reservedQuantity" = "reservedQuantity" - ${q}::int
        WHERE "branchId" = ${sale.branchId}::uuid AND "variantId" = ${i.variantId}::uuid`;
      await tx.saleItem.update({ where: { id: i.id }, data: { releasedAt: new Date() } });
    }
    await tx.stockReservation.update({ where: { saleId: sale.id }, data: { status } });
  }

  /** Shared by the customer and staff screens. No cost is included (SRS 6.3). */
  private async view(id: string) {
    const db = this.prisma;
    const s = await db.sale.findUniqueOrThrow({ where: { id } });
    const items = await this.items(db, id);
    const variants = await db.productVariant.findMany({ where: { id: { in: items.map((i) => i.variantId) } }, include: { product: true } });
    const invoice = await db.invoice.findFirst({ where: { saleId: id }, orderBy: { issuedAt: 'desc' } });
    const paid = invoice?.status === 'ISSUED' ? await this.paid(db, invoice.id) : D(0);
    const transfers = invoice ? await db.payment.findMany({ orderBy: { createdAt: 'asc' }, include: { proof: true },
      where: { method: 'BANK_TRANSFER', allocations: { some: { invoiceId: invoice.id } } } }) : [];
    return {
      id, status: s.status, createdAt: s.createdAt, fulfillmentMethod: s.fulfillmentMethod, paymentMethod: s.paymentMethod,
      customerName: s.customerNameSnapshot, customerPhone: s.customerPhoneSnapshot,
      taxTotal: s.taxTotal.toFixed(), deliveryFee: s.deliveryFee.toFixed(), totalAmount: s.totalAmount.toFixed(),
      cancellationReason: s.cancellationReason,
      expiresAt: s.status === 'PENDING_CONFIRMATION' ? (await db.stockReservation.findUniqueOrThrow({ where: { saleId: id } })).expiresAt : null,
      items: items.map((i) => {
        const v = variants.find((x) => x.id === i.variantId)!;
        return { name: v.product.name, color: v.color, storage: v.storage, quantity: i.quantity.toFixed(), unitPrice: i.unitPrice.toFixed() };
      }),
      delivery: await db.saleDelivery.findUnique({ where: { saleId: id },
        select: { status: true, recipientName: true, recipientPhone: true, addressSnapshot: true, notes: true } }),
      invoice: invoice && { id: invoice.id, invoiceNumber: invoice.invoiceNumber, status: invoice.status, paidAmount: paid.toFixed(),
        remainingAmount: invoice.status === 'ISSUED' ? Prisma.Decimal.max(invoice.totalAmount.minus(paid), 0).toFixed() : '0' },
      transfers: transfers.map((p) => ({ id: p.id, status: p.status, amount: p.amount.toFixed(), currencyCode: p.currencyCode,
        transactionReference: p.proof?.transactionReference, hasProof: !!p.proof?.proofFile, rejectionReason: p.rejectionReason })),
    };
  }
}
