import { Inject, Injectable } from '@nestjs/common';
import { amountToClose, CurrencyCode, parseAmount, settle, toYER } from '@phoneshop/shared';
import { isUniqueViolation } from '../catalog/price';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { lockRows, Tx } from '../common/transaction';
import { ExchangeRatesService } from '../currencies/exchange-rates.service';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { paidByInvoice, returnedByInvoice } from './invoices.service';

export type Method = 'CASH' | 'CASH_ON_DELIVERY' | 'BANK_TRANSFER';
export interface Allocation { invoiceId: string; amount: string }
export interface NewPayment {
  method: Method; currencyCode: CurrencyCode; amount: string; allocations: Allocation[];
  transfer?: { bankAccountId: string; transactionReference: string; transferredAt: string };
}

const invalid = (key: string) => new DomainError('VALIDATION_FAILED', 400, { key });
const sum = (values: Prisma.Decimal[]) => values.reduce((a, b) => a.plus(b), new Prisma.Decimal(0));

/** Credit already promised or returned to the customer; it cannot be allocated again (SRS 7.4). */
export async function heldByRefunds(db: Tx, paymentIds: string[]) {
  const rows = await db.refund.groupBy({ by: ['paymentId'], _sum: { amount: true },
    where: { paymentId: { in: paymentIds }, status: { in: ['PENDING', 'EXECUTED'] } } });
  return new Map(rows.map((r) => [r.paymentId, r._sum.amount ?? new Prisma.Decimal(0)]));
}

@Injectable()
export class PaymentsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(ExchangeRatesService) private readonly rates: ExchangeRatesService) {}

  private money(value: string, currency: CurrencyCode) {
    const parsed = parseAmount(value, currency);
    if (!parsed) throw invalid('amount');
    return new Prisma.Decimal(parsed);
  }

  /** SRS 4.1: a transfer is dated by its proof, never in the future. */
  private transferDate(value: string) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime()) || date.getTime() > Date.now() + 60_000) throw invalid('transferredAt');
    return date;
  }

  /** Locks the invoices (sorted) and checks they belong to one customer file group. */
  private async lockInvoices(tx: Tx, ids: string[]) {
    await lockRows(tx, 'invoices', ids);
    const invoices = await tx.invoice.findMany({ where: { id: { in: ids } } });
    if (invoices.length !== new Set(ids).size) throw new DomainError('NOT_FOUND', 404);
    if (invoices.some((i) => i.status !== 'ISSUED')) throw new DomainError('INVOICE_STATE', 409);
    return invoices;
  }

  private async primary(tx: Tx, customerId: string | null) {
    if (!customerId) return null;
    const c = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });
    return c.mergedIntoCustomerId ?? c.id;
  }

  private async sameCustomer(tx: Tx, invoices: { customerId: string | null }[], expected?: string | null) {
    const owners = new Set<string | null>();
    for (const i of invoices) owners.add(await this.primary(tx, i.customerId));
    const [owner = null] = owners;
    // An anonymous invoice cannot be grouped with anything.
    if (owners.size > 1 || (invoices.length > 1 && !owner)) throw new DomainError('CUSTOMER_MISMATCH', 409);
    if (expected !== undefined && (await this.primary(tx, expected)) !== owner) throw new DomainError('CUSTOMER_MISMATCH', 409);
    return owner;
  }

  /** What `amount` settles on a locked invoice, or null if it is more than what is owed. */
  private async value(tx: Tx, invoiceId: string, amount: Prisma.Decimal, currency: CurrencyCode, usdRate: string) {
    const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const paid = (await paidByInvoice(tx, [invoiceId])).get(invoiceId) ?? new Prisma.Decimal(0);
    const returned = (await returnedByInvoice(tx, [invoiceId])).get(invoiceId) ?? new Prisma.Decimal(0);
    const remaining = invoice.totalAmount.minus(returned).minus(paid);
    const settled = settle(remaining.toFixed(), amount.toFixed(), currency, invoice.currencyCode as CurrencyCode, usdRate);
    if (settled?.isZero()) throw invalid('amount');
    return { remaining, invoiceCurrency: invoice.currencyCode as CurrencyCode, settled: settled?.toFixed() ?? null };
  }

  /** The dollar rate at payment time is only needed when the two currencies differ. */
  private async usdRate(tx: Tx, currency: CurrencyCode, invoices: { currencyCode: string }[], at: Date) {
    return invoices.some((i) => i.currencyCode !== currency) ? this.rates.rateAt('USD', at, tx) : '1';
  }

  private async move(tx: Tx, userId: string, p: Prisma.PaymentGetPayload<object>) {
    await tx.moneyMovement.create({ data: { paymentId: p.id, branchId: p.branchId, performedBy: userId, direction: 'IN',
      method: p.method, originalAmount: p.amount, currencyCode: p.currencyCode, exchangeRate: p.exchangeRate!,
      amountYER: p.amountYER!, occurredAt: p.paidAt } });
  }

  async record(userId: string, key: string, input: NewPayment) {
    try {
      return await this.idem.run({ actorKey: userId, scope: 'payment.record', key, payload: input },
        (tx) => this.recordIn(tx, userId, input));
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('TRANSFER_REFERENCE_TAKEN', 409);
      throw e;
    }
  }

  /** For callers that already hold a transaction (sales). */
  async recordIn(tx: Tx, userId: string, input: NewPayment) {
    const { method, currencyCode } = input;
        const amount = this.money(input.amount, currencyCode);
        const lines = input.allocations.map((a) => ({ invoiceId: a.invoiceId, amount: this.money(a.amount, currencyCode) }));
        const ids = lines.map((l) => l.invoiceId);
        if (!ids.length || new Set(ids).size !== ids.length || !sum(lines.map((l) => l.amount)).eq(amount))
          throw new DomainError('ALLOCATION_MISMATCH', 409);
        const pending = method === 'BANK_TRANSFER';
        if (pending !== !!input.transfer) throw invalid('transfer');
        const invoices = await this.lockInvoices(tx, ids);
        const customerId = await this.sameCustomer(tx, invoices);
        const paidAt = input.transfer ? this.transferDate(input.transfer.transferredAt) : new Date();
        const exchangeRate = pending ? null : await this.rates.rateAt(currencyCode, paidAt, tx);
        const branch = await tx.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
        const payment = await tx.payment.create({ data: { customerId, branchId: branch.id, createdBy: userId, method,
          status: pending ? 'PENDING' : 'CONFIRMED', amount, currencyCode, paidAt, exchangeRate,
          amountYER: exchangeRate && toYER(amount.toFixed(), currencyCode, exchangeRate).toFixed() } });

        const usdRate = pending ? '1' : await this.usdRate(tx, currencyCode, invoices, paidAt);
        for (const line of lines) {
          let invoiceCurrencyAmount: string | null = null;
          if (!pending) {
            invoiceCurrencyAmount = (await this.value(tx, line.invoiceId, line.amount, currencyCode, usdRate)).settled;
            if (!invoiceCurrencyAmount) throw new DomainError('OVER_ALLOCATION', 409, { invoiceId: line.invoiceId });
          }
          await tx.paymentAllocation.create({ data: { paymentId: payment.id, invoiceId: line.invoiceId, allocatedAmount: line.amount,
            invoiceCurrencyAmount, exchangeRate: pending ? null : usdRate } });
        }
        if (input.transfer) {
          const account = await tx.bankAccount.findUnique({ where: { id: input.transfer.bankAccountId } });
          if (!account?.isActive) throw new DomainError('NOT_FOUND', 404);
          await tx.paymentProof.create({ data: { paymentId: payment.id, bankAccountId: account.id,
            transactionReference: input.transfer.transactionReference.trim(), transferredAt: paidAt } });
        } else await this.move(tx, userId, payment);
        await this.audit.record(tx, { userId, action: 'payment.record', entityType: 'payment', entityId: payment.id, after: input });
        return { id: payment.id, status: payment.status };
  }

  private async locked(tx: Tx, id: string, status: string) {
    await lockRows(tx, 'payments', [id]);
    const p = await tx.payment.findUnique({ where: { id }, include: { proof: true, allocations: { where: { reversedAt: null } } } });
    if (!p) throw new DomainError('NOT_FOUND', 404);
    if (p.status !== status) throw new DomainError('PAYMENT_STATE', 409, { status: p.status });
    return p;
  }

  /** SRS 7.2: only now does the transfer count, checked against what is still owed. */
  verify(userId: string, key: string, id: string, input: { transferredAt?: string; keepExcessAsCredit?: boolean }) {
    return this.idem.run({ actorKey: userId, scope: `payment.verify:${id}`, key, payload: input }, async (tx) => {
      const p = await this.locked(tx, id, 'PENDING');
      const currency = p.currencyCode as CurrencyCode;
      const ids = p.allocations.map((a) => a.invoiceId).sort();
      const invoices = await this.lockInvoices(tx, ids);
      const paidAt = input.transferredAt ? this.transferDate(input.transferredAt) : p.proof!.transferredAt;
      const exchangeRate = await this.rates.rateAt(currency, paidAt, tx);
      const usdRate = await this.usdRate(tx, currency, invoices, paidAt);
      let allocated = new Prisma.Decimal(0);
      for (const a of [...p.allocations].sort((x, y) => (x.invoiceId < y.invoiceId ? -1 : 1))) {
        const v = await this.value(tx, a.invoiceId, a.allocatedAmount, currency, usdRate);
        if (v.settled) {
          await tx.paymentAllocation.update({ where: { id: a.id }, data: { invoiceCurrencyAmount: v.settled, exchangeRate: usdRate } });
          allocated = allocated.plus(a.allocatedAmount);
          continue;
        }
        if (!input.keepExcessAsCredit) throw new DomainError('OVER_ALLOCATION', 409, { invoiceId: a.invoiceId });
        await tx.paymentAllocation.update({ where: { id: a.id }, data: { reversedAt: new Date(), reversedBy: userId,
          reversalReason: 'exceeds the amount owed at verification' } });
        if (v.remaining.lte(0)) continue;
        const part = amountToClose(v.remaining.toFixed(), currency, v.invoiceCurrency, usdRate).toFixed();
        await tx.paymentAllocation.create({ data: { paymentId: id, invoiceId: a.invoiceId, allocatedAmount: part,
          invoiceCurrencyAmount: v.remaining, exchangeRate: usdRate } });
        allocated = allocated.plus(part);
      }
      // An invoice cancelled while the transfer waited also leaves money unallocated.
      if (allocated.lt(p.amount) && !input.keepExcessAsCredit) throw new DomainError('OVER_ALLOCATION', 409);
      const payment = await tx.payment.update({ where: { id }, data: { status: 'CONFIRMED', paidAt, exchangeRate,
        amountYER: toYER(p.amount.toFixed(), currency, exchangeRate).toFixed(), reviewedBy: userId, reviewedAt: new Date() } });
      await tx.paymentProof.update({ where: { paymentId: id }, data: { reviewStatus: 'APPROVED', reviewedBy: userId } });
      await this.move(tx, userId, payment);
      await this.audit.record(tx, { userId, action: 'payment.verify', entityType: 'payment', entityId: id,
        after: { ...input, paidAt, exchangeRate, allocated: allocated.toFixed() } });
      return { id, status: 'CONFIRMED', unallocatedAmount: p.amount.minus(allocated).toFixed() };
    });
  }

  reject(userId: string, key: string, id: string, reason: string) {
    return this.idem.run({ actorKey: userId, scope: `payment.reject:${id}`, key, payload: { reason } }, async (tx) => {
      const p = await this.locked(tx, id, 'PENDING');
      await this.release(tx, userId, id, p.allocations.map((a) => a.invoiceId), reason);
      await tx.payment.update({ where: { id }, data: { status: 'REJECTED', reviewedBy: userId, reviewedAt: new Date(), rejectionReason: reason } });
      await tx.paymentProof.update({ where: { paymentId: id }, data: { reviewStatus: 'REJECTED', reviewedBy: userId } });
      await this.audit.record(tx, { userId, action: 'payment.reject', entityType: 'payment', entityId: id, after: { reason } });
      return { id, status: 'REJECTED' };
    });
  }

  private async release(tx: Tx, userId: string, paymentId: string, invoiceIds: string[], reason: string) {
    await lockRows(tx, 'invoices', invoiceIds);
    await tx.paymentAllocation.updateMany({ where: { paymentId, reversedAt: null },
      data: { reversedAt: new Date(), reversedBy: userId, reversalReason: reason } });
  }

  /** Allocates credit left by a cancelled invoice, at the rate of the original payment time (SRS 4.1, 7.3). */
  allocate(userId: string, key: string, id: string, allocations: Allocation[]) {
    return this.idem.run({ actorKey: userId, scope: `payment.allocate:${id}`, key, payload: allocations }, async (tx) => {
      const p = await this.locked(tx, id, 'CONFIRMED');
      const currency = p.currencyCode as CurrencyCode;
      const lines = allocations.map((a) => ({ invoiceId: a.invoiceId, amount: this.money(a.amount, currency) }))
        .sort((a, b) => (a.invoiceId < b.invoiceId ? -1 : 1));
      const ids = lines.map((l) => l.invoiceId);
      if (!ids.length || new Set(ids).size !== ids.length) throw invalid('allocations');
      const held = (await heldByRefunds(tx, [id])).get(id) ?? new Prisma.Decimal(0);
      const credit = p.amount.minus(sum(p.allocations.map((a) => a.allocatedAmount))).minus(held);
      if (sum(lines.map((l) => l.amount)).gt(credit)) throw new DomainError('OVER_ALLOCATION', 409);
      const invoices = await this.lockInvoices(tx, ids);
      await this.sameCustomer(tx, invoices, p.customerId);
      const usdRate = await this.usdRate(tx, currency, invoices, p.paidAt);
      for (const line of lines) {
        const { settled } = await this.value(tx, line.invoiceId, line.amount, currency, usdRate);
        if (!settled) throw new DomainError('OVER_ALLOCATION', 409, { invoiceId: line.invoiceId });
        await tx.paymentAllocation.create({ data: { paymentId: id, invoiceId: line.invoiceId, allocatedAmount: line.amount,
          invoiceCurrencyAmount: settled, exchangeRate: usdRate } });
      }
      await this.audit.record(tx, { userId, action: 'payment.allocate', entityType: 'payment', entityId: id, after: { allocations } });
      return { id };
    });
  }

  /** Locks payments before the invoice, like verification, and returns the live allocations. */
  async detach(tx: Tx, invoiceId: string) {
    const where = { invoiceId, reversedAt: null };
    const ids = (await tx.paymentAllocation.findMany({ where, select: { paymentId: true } })).map((a) => a.paymentId);
    await lockRows(tx, 'payments', ids);
    await lockRows(tx, 'invoices', [invoiceId]);
    return tx.paymentAllocation.findMany({ where, include: { payment: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  }

  /**
   * SRS 8.3: moves a cancelled invoice's money to its replacement, at the rate already used.
   * What no longer fits becomes a PENDING refund for the accountant.
   */
  async carryOver(tx: Tx, userId: string, old: Awaited<ReturnType<PaymentsService['detach']>>, invoiceId: string, reason: string) {
    const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const invoiceCurrency = invoice.currencyCode as CurrencyCode;
    let remaining = invoice.totalAmount;
    for (const a of old) {
      const data = { paymentId: a.paymentId, invoiceId, allocatedAmount: a.allocatedAmount };
      // A transfer still waiting for review is checked against the new invoice when verified.
      if (!a.invoiceCurrencyAmount) {
        await tx.paymentAllocation.create({ data });
        continue;
      }
      const currency = a.payment.currencyCode as CurrencyCode;
      const rate = a.exchangeRate!.toFixed();
      let part = a.allocatedAmount;
      let settled = settle(remaining.toFixed(), part.toFixed(), currency, invoiceCurrency, rate)?.toFixed();
      if (!settled) {
        part = remaining.gt(0) ? Prisma.Decimal.min(part, amountToClose(remaining.toFixed(), currency, invoiceCurrency, rate).toFixed()) : new Prisma.Decimal(0);
        settled = remaining.toFixed();
      }
      if (part.gt(0) && new Prisma.Decimal(settled).gt(0)) {
        await tx.paymentAllocation.create({ data: { ...data, allocatedAmount: part, invoiceCurrencyAmount: settled, exchangeRate: rate } });
        remaining = remaining.minus(settled);
      } else part = new Prisma.Decimal(0);
      const excess = a.allocatedAmount.minus(part);
      if (excess.gt(0)) {
        const refund = await tx.refund.create({ data: { paymentId: a.paymentId, amount: excess, currencyCode: a.payment.currencyCode, reason, createdBy: userId } });
        await this.audit.record(tx, { userId, action: 'refund.request', entityType: 'refund', entityId: refund.id,
          after: { amount: excess.toFixed(), currencyCode: a.payment.currencyCode, reason } });
      }
    }
  }

  /** SRS 14.12: for entry mistakes. The original stays; an opposite movement is added. */
  reverse(userId: string, key: string, id: string, reason: string) {
    return this.idem.run({ actorKey: userId, scope: `payment.reverse:${id}`, key, payload: { reason } }, async (tx) => {
      const p = await this.locked(tx, id, 'CONFIRMED');
      if ((await heldByRefunds(tx, [id])).size) throw new DomainError('PAYMENT_HAS_REFUND', 409);
      await this.release(tx, userId, id, p.allocations.map((a) => a.invoiceId), reason);
      await tx.payment.update({ where: { id }, data: { status: 'REVERSED', reversedBy: userId, reversedAt: new Date(), reversalReason: reason } });
      if (p.proof) await tx.paymentProof.update({ where: { paymentId: id }, data: { reviewStatus: 'REVERSED' } });
      const original = await tx.moneyMovement.findFirstOrThrow({ where: { paymentId: id, reversesId: null } });
      const { id: reversesId, ...copy } = original;
      await tx.moneyMovement.create({ data: { ...copy, reversesId, direction: 'OUT', performedBy: userId, occurredAt: new Date() } });
      await this.audit.record(tx, { userId, action: 'payment.reverse', entityType: 'payment', entityId: id,
        before: { status: 'CONFIRMED' }, after: { status: 'REVERSED', reason } });
      return { id, status: 'REVERSED' };
    });
  }

  async list(status: string | undefined, page: number) {
    const rows = await this.prisma.payment.findMany({ where: { status }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: (page - 1) * 50, take: 50,
      include: { proof: true, allocations: { where: { reversedAt: null }, include: { invoice: true } } } });
    const held = await heldByRefunds(this.prisma, rows.map((p) => p.id));
    return rows.map((p) => ({ id: p.id, method: p.method, status: p.status, currencyCode: p.currencyCode, amount: p.amount.toFixed(),
      paidAt: p.paidAt, transactionReference: p.proof?.transactionReference ?? null,
      unallocatedAmount: p.status === 'CONFIRMED' ? p.amount.minus(sum(p.allocations.map((a) => a.allocatedAmount))).minus(held.get(p.id) ?? 0).toFixed() : '0',
      invoices: p.allocations.map((a) => ({ id: a.invoiceId, invoiceNumber: a.invoice.invoiceNumber, amount: a.allocatedAmount.toFixed() })) }));
  }
}
