import { Inject, Injectable } from '@nestjs/common';
import { CurrencyCode, parseAmount, roundMoney, shopDateKey } from '@phoneshop/shared';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { lockRows, Tx } from '../common/transaction';
import { customerGroupIds } from '../customers/customer-group';
import { ExchangeRatesService } from '../currencies/exchange-rates.service';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';

export interface InvoiceLine {
  description: string; itemType: 'PRODUCT' | 'SERVICE' | 'PART' | 'DELIVERY_FEE'; quantity: number; unitPrice: string;
  discountAmount?: string; taxable?: boolean; taxRate?: string; saleItemId?: string; serviceId?: string; unitCostSnapshot?: string;
}
export interface NewInvoice {
  source: { saleId: string } | { repairTicketId: string } | { softwareRequestId: string };
  customerId: string | null; currencyCode: CurrencyCode; items: InvoiceLine[]; replacesInvoiceId?: string;
}

const zero = () => new Prisma.Decimal(0);
const invalid = (key: string) => new DomainError('VALIDATION_FAILED', 400, { key });

/** Confirmed, unreversed money per invoice. Pending transfers have no invoice amount yet. */
export async function paidByInvoice(db: Tx, ids: string[]) {
  const rows = await db.paymentAllocation.groupBy({ by: ['invoiceId'], _sum: { invoiceCurrencyAmount: true },
    where: { invoiceId: { in: ids }, reversedAt: null } });
  return new Map(rows.map((r) => [r.invoiceId, r._sum.invoiceCurrencyAmount ?? zero()]));
}

/** SRS 11.2: the invoice never changes; accepted returns lower what is owed on it. */
export async function returnedByInvoice(db: Tx, ids: string[]) {
  const rows = await db.salesReturn.groupBy({ by: ['invoiceId'], _sum: { totalAmount: true },
    where: { invoiceId: { in: ids }, status: 'ACCEPTED' } });
  return new Map(rows.map((r) => [r.invoiceId, r._sum.totalAmount ?? zero()]));
}

/** SRS 6.4: the payment state is computed, never stored. */
export const paymentState = (total: Prisma.Decimal, paid: Prisma.Decimal) =>
  paid.gte(total) ? 'PAID' : paid.gt(0) ? 'PARTIALLY_PAID' : 'UNPAID';

@Injectable()
export class InvoicesService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(ExchangeRatesService) private readonly rates: ExchangeRatesService,
              @Inject(SettingsService) private readonly settings: SettingsService) {}

  /**
   * SRS 6.3. Internal only: sales, repairs and software requests call it inside their own
   * transaction, after checking their own state. There is no public create endpoint.
   */
  async issue(tx: Tx, userId: string, input: NewInvoice) {
    const { currencyCode } = input;
    if (!input.items.length) throw invalid('items');
    if (input.customerId) {
      await lockRows(tx, 'customers', [input.customerId]);
      const customer = await tx.customer.findUnique({ where: { id: input.customerId } });
      if (!customer) throw new DomainError('NOT_FOUND', 404);
      if (customer.mergedIntoCustomerId) throw new DomainError('CUSTOMER_MERGED', 409);
    }
    const taxRate = new Prisma.Decimal(await this.settings.get('tax.ratePercent', tx));
    const money = (value: string, allowZero = true) => {
      const parsed = parseAmount(value, currencyCode, allowZero);
      if (parsed === null) throw invalid('amount');
      return new Prisma.Decimal(parsed);
    };
    let subtotal = zero(), discounts = zero(), taxes = zero();
    const items = input.items.map(({ taxable = true, taxRate: fixedRate, ...line }, position) => {
      if (!Number.isInteger(line.quantity) || line.quantity < 1) throw invalid('quantity');
      const unitPrice = money(line.unitPrice), discountAmount = money(line.discountAmount ?? '0');
      const gross = unitPrice.times(line.quantity), net = gross.minus(discountAmount);
      if (net.lt(0)) throw invalid('discountAmount');
      // SRS 6.3: tax is added on top, after the discount.
      // An online order keeps the rate the customer saw.
      const rate = !taxable ? zero() : fixedRate !== undefined ? new Prisma.Decimal(fixedRate) : taxRate;
      const taxAmount = new Prisma.Decimal(roundMoney(net.times(rate).div(100).toFixed(), currencyCode).toFixed());
      subtotal = subtotal.plus(gross); discounts = discounts.plus(discountAmount); taxes = taxes.plus(taxAmount);
      return { ...line, position, unitPrice, discountAmount, taxRate: rate, taxAmount, lineTotal: net.plus(taxAmount) };
    });
    const total = subtotal.minus(discounts).plus(taxes);
    if (total.gte('1e13')) throw invalid('items');
    const s = await this.rates.snapshot(total.toFixed(), currencyCode, undefined, tx);
    const branch = await tx.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });

    // The counter row stays locked until commit, so a rollback leaves no gap.
    const year = Number(shopDateKey(new Date()).slice(0, 4));
    const [{ last }] = await tx.$queryRaw<{ last: number }[]>`
      INSERT INTO "invoice_counters" AS c ("year","last") VALUES (${year}, 1)
      ON CONFLICT ("year") DO UPDATE SET "last" = c."last" + 1 RETURNING "last"`;
    const invoiceNumber = `INV-${year}-${String(last).padStart(6, '0')}`;

    const row = await tx.invoice.create({ data: {
      ...input.source, replacesInvoiceId: input.replacesInvoiceId, customerId: input.customerId, branchId: branch.id,
      invoiceNumber, currencyCode, subtotalAmount: subtotal, discountTotal: discounts, taxTotal: taxes, totalAmount: total,
      exchangeRate: s.exchangeRate, totalAmountYER: s.amountYER, issuedBy: userId, items: { create: items },
    } });
    await this.audit.record(tx, { userId, action: 'invoice.issue', entityType: 'invoice', entityId: row.id,
      after: { invoiceNumber, total: total.toFixed(), currencyCode, ...input.source } });
    return { id: row.id, invoiceNumber };
  }

  cancel(userId: string, key: string, id: string, reason: string) {
    return this.idem.run({ actorKey: userId, scope: `invoice.cancel:${id}`, key, payload: { reason } },
      (tx) => this.cancelIn(tx, userId, id, reason));
  }

  /** SRS 6.3, 7.3: allocations are reversed, not deleted; the money stays as credit on its payment. */
  async cancelIn(tx: Tx, userId: string, id: string, reason: string) {
    await lockRows(tx, 'invoices', [id]);
    const invoice = await tx.invoice.findUnique({ where: { id } });
    if (!invoice) throw new DomainError('NOT_FOUND', 404);
    if (invoice.status !== 'ISSUED') throw new DomainError('INVOICE_STATE', 409);
    const reversal = { reversedAt: new Date(), reversedBy: userId, reversalReason: reason };
    const { count } = await tx.paymentAllocation.updateMany({ where: { invoiceId: id, reversedAt: null }, data: reversal });
    await tx.invoice.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: reversal.reversedAt,
      cancelledBy: userId, cancellationReason: reason } });
    await this.audit.record(tx, { userId, action: 'invoice.cancel', entityType: 'invoice', entityId: id,
      before: { status: 'ISSUED' }, after: { status: 'CANCELLED', reason, reversedAllocations: count } });
    return { id, status: 'CANCELLED' };
  }

  async list(page: number, customerId?: string) {
    // A merged file keeps its invoices, so the whole group is queried.
    const group = customerId ? { in: await customerGroupIds(this.prisma, customerId) } : undefined;
    const rows = await this.prisma.invoice.findMany({ where: { customerId: group }, orderBy: [{ issuedAt: 'desc' }, { id: 'asc' }],
      skip: (page - 1) * 50, take: 50 });
    const paid = await paidByInvoice(this.prisma, rows.map((r) => r.id));
    const returned = await returnedByInvoice(this.prisma, rows.map((r) => r.id));
    return rows.map((r) => this.summary(r, paid.get(r.id) ?? zero(), returned.get(r.id) ?? zero()));
  }

  private summary(r: Prisma.InvoiceGetPayload<object>, paid: Prisma.Decimal, returned: Prisma.Decimal) {
    const open = r.status === 'ISSUED';
    const due = r.totalAmount.minus(returned);
    return { id: r.id, invoiceNumber: r.invoiceNumber, status: r.status, issuedAt: r.issuedAt, currencyCode: r.currencyCode,
      totalAmount: r.totalAmount.toFixed(), returnedAmount: returned.toFixed(), paidAmount: paid.toFixed(),
      remainingAmount: open ? Prisma.Decimal.max(due.minus(paid), 0).toFixed() : '0',
      paymentStatus: open ? paymentState(due, paid) : null };
  }

  /** SRS 6.3: cost is returned only to holders of cost.view. */
  async get(id: string, withCost: boolean) {
    const r = await this.prisma.invoice.findUnique({ where: { id }, include: {
      items: { orderBy: { position: 'asc' } },
      allocations: { include: { payment: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } } });
    if (!r) throw new DomainError('NOT_FOUND', 404);
    const paid = (await paidByInvoice(this.prisma, [id])).get(id) ?? zero();
    return {
      ...this.summary(r, paid, (await returnedByInvoice(this.prisma, [id])).get(id) ?? zero()), saleId: r.saleId, repairTicketId: r.repairTicketId, softwareRequestId: r.softwareRequestId, customerId: r.customerId, cancellationReason: r.cancellationReason,
      subtotalAmount: r.subtotalAmount.toFixed(), discountTotal: r.discountTotal.toFixed(), taxTotal: r.taxTotal.toFixed(),
      items: r.items.map((i) => ({ description: i.description, itemType: i.itemType, quantity: i.quantity.toFixed(),
        unitPrice: i.unitPrice.toFixed(), discountAmount: i.discountAmount.toFixed(), taxAmount: i.taxAmount.toFixed(),
        lineTotal: i.lineTotal.toFixed(), ...(withCost && { unitCostSnapshot: i.unitCostSnapshot?.toFixed() ?? null }) })),
      allocations: r.allocations.map((a) => ({ paymentId: a.paymentId, method: a.payment.method, paymentStatus: a.payment.status,
        amount: a.allocatedAmount.toFixed(), currencyCode: a.payment.currencyCode,
        invoiceAmount: a.invoiceCurrencyAmount?.toFixed() ?? null, reversedAt: a.reversedAt })),
    };
  }
}
