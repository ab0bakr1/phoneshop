import { Inject, Injectable } from '@nestjs/common';
import { CurrencyCode, parseAmount, roundMoney, shopDateKey, toYER } from '@phoneshop/shared';
import { randomUUID } from 'node:crypto';
import { InvoiceLine, InvoicesService, paidByInvoice } from '../billing/invoices.service';
import { NewPayment, PaymentsService } from '../billing/payments.service';
import { isUniqueViolation } from '../catalog/price';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { inTransaction, lockRows, Tx } from '../common/transaction';
import { ExchangeRatesService } from '../currencies/exchange-rates.service';
import { deviceCostYER } from '../finance/device-costs.service';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { StockService } from '../stock/stock.service';

export interface SaleLine {
  variantId: string; productUnitId?: string; quantity: number; discountAmount?: string;
  warrantyDays?: number; warrantyTerms?: string; warrantyExclusions?: string;
}
export interface NewSale {
  customerId?: string; currencyCode: CurrencyCode; items: SaleLine[]; orderDiscount?: string;
  payments: Omit<NewPayment, 'allocations'>[];
}

const invalid = (key: string) => new DomainError('VALIDATION_FAILED', 400, { key });
const D = (v: string | number | Prisma.Decimal) => new Prisma.Decimal(v);

class Quote { constructor(readonly total: string) {} }

@Injectable()
export class SalesService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(ExchangeRatesService) private readonly rates: ExchangeRatesService,
              @Inject(SettingsService) private readonly settings: SettingsService,
              @Inject(StockService) private readonly stock: StockService,
              @Inject(InvoicesService) private readonly invoices: InvoicesService,
              @Inject(PaymentsService) private readonly payments: PaymentsService) {}

  /** In-store sale: stock, invoice, payments and warranties commit together (SRS 6.2). */
  async create(userId: string, permissions: Set<string>, key: string, input: NewSale) {
    try {
      return await this.idem.run({ actorKey: userId, scope: 'sale.create', key, payload: input },
        (tx) => this.createIn(tx, userId, permissions, input));
    } catch (e) {
      // The only unique value a user types here is the transfer reference.
      if (isUniqueViolation(e)) throw new DomainError('TRANSFER_REFERENCE_TAKEN', 409);
      throw e;
    }
  }

  private async createIn(tx: Tx, userId: string, permissions: Set<string>, input: NewSale, quoteOnly = false) {
    const { currencyCode, customerId = null } = input;
    if (!input.items.length) throw invalid('items');
    if (input.payments.length && !permissions.has('payments.record_cash')) throw new DomainError('FORBIDDEN', 403);
    const units = input.items.flatMap((i) => i.productUnitId ?? []);
    if (new Set(units).size !== units.length) throw invalid('productUnitId');
    const money = (v: string) => {
      const parsed = parseAmount(v, currencyCode, true);
      if (parsed === null) throw invalid('discountAmount');
      return D(parsed);
    };
    const { id: branchId } = await tx.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
    const saleId = randomUUID();

    // Fixed order, so two carts with the same goods cannot deadlock.
    const sorted = [...input.items].sort((a, b) =>
      `${a.variantId}${a.productUnitId ?? ''}`.localeCompare(`${b.variantId}${b.productUnitId ?? ''}`));
    const lines = [];
    for (const item of sorted) {
      const { variantId, productUnitId, quantity } = item;
      if (!Number.isInteger(quantity) || quantity < 1) throw invalid('quantity');
      const v = await tx.productVariant.findUnique({ where: { id: variantId }, include: { product: true } });
      if (!v) throw new DomainError('NOT_FOUND', 404);
      if (!v.isActive || !v.product.isActive) throw new DomainError('ITEM_INACTIVE', 409);
      const serialized = v.stockType === 'SERIALIZED';
      if (serialized !== !!productUnitId || (serialized && quantity !== 1)) throw invalid('productUnitId');

      let cost: Prisma.Decimal;
      if (productUnitId) {
        // SRS 14.3, 17.2: the check and the change are one statement.
        const { count } = await tx.productUnit.updateMany({
          where: { id: productUnitId, variantId, branchId, status: 'AVAILABLE' }, data: { status: 'SOLD' } });
        if (!count) throw new DomainError('STOCK_UNAVAILABLE', 409, { productUnitId });
        const cycle = await tx.productUnitAcquisition.findFirst({ where: { productUnitId, endedAt: null } });
        if (!cycle) throw new DomainError('COST_REQUIRED', 400);
        cost = await deviceCostYER(tx, cycle.id);
        await tx.productUnitAcquisition.update({ where: { id: cycle.id }, data: { endedAt: new Date() } });
      } else {
        const rows = await tx.$queryRaw<{ cost: string | null }[]>`
          UPDATE "inventories" SET "quantity" = "quantity" - ${quantity}::int
          WHERE "branchId" = ${branchId}::uuid AND "variantId" = ${variantId}::uuid AND "quantity" - ${quantity}::int >= "reservedQuantity"
          RETURNING "averageCostYER"::text AS cost`;
        if (!rows[0]) throw new DomainError('STOCK_UNAVAILABLE', 409, { variantId });
        if (rows[0].cost === null) throw new DomainError('COST_REQUIRED', 400);
        cost = D(rows[0].cost);
      }
      await tx.stockMovement.create({ data: { branchId, variantId, productUnitId, quantity: -quantity, movementType: 'SALE',
        sourceType: 'SALE', sourceId: saleId, performedBy: userId, reason: 'sale', unitCostYER: cost } });

      // SRS 4.1: catalog price converted through YER at today's approved rate.
      let price = D(v.salePrice);
      if (v.currencyCode !== currencyCode) {
        const yer = toYER(price.toFixed(), v.currencyCode as CurrencyCode, await this.rates.rateAt(v.currencyCode as CurrencyCode, undefined, tx));
        price = D(roundMoney(D(yer.toFixed()).div(await this.rates.rateAt(currencyCode, undefined, tx)).toFixed(), currencyCode).toFixed());
      }
      const discount = money(item.discountAmount ?? '0');
      const net = price.times(quantity).minus(discount);
      if (net.lt(0)) throw invalid('discountAmount');
      lines.push({ item, id: randomUUID(), name: v.product.name, price, discount, net, cost });
    }

    // SRS 6.3: a discount on the total is spread over the lines in proportion to their net.
    const order = money(input.orderDiscount ?? '0');
    if (order.gt(0)) {
      const total = lines.reduce((s, l) => s.plus(l.net), D(0));
      if (order.gt(total)) throw invalid('orderDiscount');
      let left = order;
      let base = total;
      for (const l of lines) {
        const share = base.eq(0) ? D(0) : D(roundMoney(left.times(l.net).div(base).toFixed(), currencyCode).toFixed());
        l.discount = l.discount.plus(share);
        left = left.minus(share);
        base = base.minus(l.net);
      }
    }
    if (lines.some((l) => l.discount.gt(0)) && !permissions.has('discounts.grant')) throw new DomainError('FORBIDDEN', 403);

    const items: InvoiceLine[] = lines.map((l) => ({ description: l.name, itemType: 'PRODUCT', quantity: l.item.quantity,
      unitPrice: l.price.toFixed(), discountAmount: l.discount.toFixed(), saleItemId: l.id,
      // Invoice items keep the unit cost in YER, like the sale item.
      unitCostSnapshot: l.cost.toFixed() }));
    const { id: invoiceId, invoiceNumber } = await this.invoices.issue(tx, userId,
      { source: { saleId }, customerId, currencyCode, items });
    const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { items: true } });

    // The quote stops here: the exception rolls back stock, invoice and number.
    if (quoteOnly) throw new Quote(invoice.totalAmount.toFixed());

    const customer = customerId ? await tx.customer.findUniqueOrThrow({ where: { id: customerId } }) : null;
    await tx.sale.create({ data: { id: saleId, branchId, customerId, createdBy: userId, channel: 'STORE',
      fulfillmentMethod: 'PICKUP', currencyCode, discountTotal: invoice.discountTotal, taxTotal: invoice.taxTotal,
      totalAmount: invoice.totalAmount, exchangeRate: invoice.exchangeRate, totalAmountYER: invoice.totalAmountYER,
      customerNameSnapshot: customer?.fullName, customerPhoneSnapshot: customer?.phoneNormalized } });

    const defaultDays = Number(await this.settings.get('warranty.productDays', tx));
    const terms = await this.settings.get('warranty.productTerms', tx);
    const exclusions = await this.settings.get('warranty.productExclusions', tx);
    const now = new Date();
    for (const l of lines) {
      const billed = invoice.items.find((i) => i.saleItemId === l.id)!;
      await tx.saleItem.create({ data: { id: l.id, saleId, variantId: l.item.variantId, productUnitId: l.item.productUnitId,
        quantity: l.item.quantity, unitPrice: l.price, unitCostSnapshot: l.cost, discountAmount: l.discount,
        taxRate: billed.taxRate, taxAmount: billed.taxAmount } });
      const days = l.item.warrantyDays ?? defaultDays;
      if (!Number.isInteger(days) || days < 0 || days > 3650) throw invalid('warrantyDays');
      // SRS 11.1: starts at handover, which is now for an in-store sale.
      if (days) await tx.warranty.create({ data: { warrantyType: 'PRODUCT', saleItemId: l.id, startsAt: now,
        endsAt: new Date(now.getTime() + days * 86_400_000), terms: l.item.warrantyTerms ?? terms,
        exclusions: l.item.warrantyExclusions ?? exclusions } });
    }

    for (const p of input.payments) {
      if (p.method === 'CASH_ON_DELIVERY') throw invalid('method');
      if (!customerId && p.method !== 'CASH') throw new DomainError('SALE_PAYMENT_REQUIRED', 409);
      await this.payments.recordIn(tx, userId, { ...p, allocations: [{ invoiceId, amount: p.amount }] });
    }
    // An anonymous buyer leaves no debt behind.
    if (!customerId) {
      const paid = (await paidByInvoice(tx, [invoiceId])).get(invoiceId) ?? D(0);
      if (paid.lt(invoice.totalAmount)) throw new DomainError('SALE_PAYMENT_REQUIRED', 409);
    }
    await this.audit.record(tx, { userId, action: 'sale.create', entityType: 'sale', entityId: saleId, after: input });
    return { id: saleId, invoiceId, invoiceNumber };
  }

  /** The exact total, computed by the same code as the sale and then rolled back. */
  async quote(userId: string, permissions: Set<string>, input: NewSale) {
    try {
      await inTransaction(this.prisma, (tx) => this.createIn(tx, userId, permissions, { ...input, payments: [] }, true));
    } catch (e) {
      if (e instanceof Quote) return { totalAmount: e.total };
      throw e;
    }
    throw new Error('quote was not rolled back');
  }

  /** Entry mistakes only: same shop day, goods in the shop. Later cases are returns (unit 9). */
  cancel(userId: string, key: string, id: string, input: { reason: string; goodsReturned: true }) {
    return this.idem.run({ actorKey: userId, scope: `sale.cancel:${id}`, key, payload: input }, async (tx) => {
      await lockRows(tx, 'sales', [id]);
      const sale = await tx.sale.findUnique({ where: { id } });
      if (!sale) throw new DomainError('NOT_FOUND', 404);
      // Online sales are corrected by a return: this shortcut is for entry mistakes at the counter.
      if (sale.status !== 'COMPLETED' || sale.channel !== 'STORE') throw new DomainError('SALE_STATE', 409);
      if (shopDateKey(sale.createdAt) !== shopDateKey(new Date())) throw new DomainError('SALE_CANCEL_WINDOW', 409);
      // A returned quantity is already back in stock; cancelling would add it twice.
      if (await tx.salesReturn.count({ where: { saleId: id, status: { in: ['REQUESTED', 'ACCEPTED'] } } }))
        throw new DomainError('SALE_HAS_RETURN', 409);
      const items = await tx.saleItem.findMany({ where: { saleId: id }, orderBy: [{ variantId: 'asc' }, { productUnitId: 'asc' }] });
      const now = new Date();
      for (const i of items) {
        // Released already means the shop bought the device back.
        if (i.releasedAt) throw new DomainError('SALE_STATE', 409);
        if (i.productUnitId) {
          const { count } = await tx.productUnit.updateMany({ where: { id: i.productUnitId, status: 'SOLD' }, data: { status: 'AVAILABLE' } });
          const cycle = await tx.productUnitAcquisition.findFirst({ where: { productUnitId: i.productUnitId, voidedAt: null }, orderBy: { acquiredAt: 'desc' } });
          if (!count || !cycle) throw new DomainError('SALE_STATE', 409);
          await tx.productUnitAcquisition.update({ where: { id: cycle.id }, data: { endedAt: null } });
        } else await this.stock.addQuantity(tx, sale.branchId, i.variantId, i.quantity.toNumber(), i.unitCostSnapshot!.toFixed());
        await tx.stockMovement.create({ data: { branchId: sale.branchId, variantId: i.variantId, productUnitId: i.productUnitId,
          quantity: i.quantity, movementType: 'SALE_CANCEL', sourceType: 'SALE', sourceId: id, performedBy: userId,
          reason: input.reason, unitCostYER: i.unitCostSnapshot } });
        await tx.saleItem.update({ where: { id: i.id }, data: { releasedAt: now } });
      }
      await tx.warranty.updateMany({ where: { saleItemId: { in: items.map((i) => i.id) }, voidedAt: null },
        data: { voidedAt: now, voidedBy: userId, voidReason: input.reason } });
      const invoice = await tx.invoice.findFirst({ where: { saleId: id, status: 'ISSUED' } });
      if (invoice) await this.invoices.cancelIn(tx, userId, invoice.id, input.reason);
      await tx.sale.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: now, cancelledBy: userId, cancellationReason: input.reason } });
      await this.audit.record(tx, { userId, action: 'sale.cancel', entityType: 'sale', entityId: id, after: input });
      return { id, status: 'CANCELLED' };
    });
  }

  list(page: number) {
    return this.prisma.sale.findMany({ where: { channel: 'STORE' }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 50 });
  }

  /** Cost is returned only to holders of cost.view (SRS 6.3). */
  async get(id: string, withCost: boolean) {
    const sale = await this.prisma.sale.findUnique({ where: { id } });
    if (!sale) throw new DomainError('NOT_FOUND', 404);
    const items = await this.prisma.saleItem.findMany({ where: { saleId: id } });
    const warranties = await this.prisma.warranty.findMany({ where: { saleItemId: { in: items.map((i) => i.id) } } });
    const invoices = await this.prisma.invoice.findMany({ where: { saleId: id }, select: { id: true, invoiceNumber: true, status: true } });
    const billed = await this.prisma.invoiceItem.findMany({ where: { saleItemId: { in: items.map((i) => i.id) } } });
    const returns = await this.prisma.salesReturnItem.findMany({
      where: { saleItemId: { in: items.map((i) => i.id) }, salesReturn: { status: { in: ['REQUESTED', 'ACCEPTED'] } } } });
    const returnable = (i: (typeof items)[number]) => i.productUnitId && i.releasedAt ? '0'
      : returns.filter((r) => r.saleItemId === i.id).reduce((left, r) => left.minus(r.quantity), i.quantity).toFixed();
    const salesReturns = await this.prisma.salesReturn.findMany({ where: { saleId: id }, orderBy: { createdAt: 'asc' },
      select: { id: true, status: true, createdAt: true } });
    return { ...sale, invoices, returns: salesReturns, items: items.map(({ unitCostSnapshot, ...i }) => ({ ...i, ...(withCost && { unitCostSnapshot }),
      returnableQuantity: returnable({ ...i, unitCostSnapshot }),
      description: billed.find((b) => b.saleItemId === i.id)?.description,
      lineTotal: billed.find((b) => b.saleItemId === i.id)?.lineTotal,
      warranty: warranties.find((w) => w.saleItemId === i.id) ?? null })) };
  }

  /** SRS 11.1, 17.9: product and repair warranties, by invoice number, device (IMEI or serial) or ticket number. */
  warranties(q: string) {
    return this.prisma.$queryRaw`
      SELECT w."id", w."warrantyType", w."startsAt", w."endsAt", w."terms", w."exclusions", w."voidedAt",
          si."saleId", t."id" AS "repairTicketId", t."ticketNumber", coalesce(u."imei", t."imei") AS "imei", u."serialNumber",
          (SELECT i."invoiceNumber" FROM "invoices" i WHERE i."saleId" = si."saleId" OR i."repairTicketId" = t."id"
            ORDER BY (i."status" = 'ISSUED') DESC, i."issuedAt" DESC LIMIT 1) AS "invoiceNumber"
      FROM "warranties" w
        LEFT JOIN "sale_items" si ON si."id" = w."saleItemId"
        LEFT JOIN "product_units" u ON u."id" = si."productUnitId"
        LEFT JOIN "repair_tickets" t ON t."id" = w."repairTicketId"
      WHERE u."imei" = ${q} OR u."serialNumber" = ${q} OR t."imei" = ${q} OR t."ticketNumber" = ${q}
        OR EXISTS (SELECT 1 FROM "invoices" i WHERE i."invoiceNumber" = ${q}
          AND (i."saleId" = si."saleId" OR i."repairTicketId" = t."id"))
      ORDER BY w."startsAt" DESC LIMIT 50`;
  }
}
