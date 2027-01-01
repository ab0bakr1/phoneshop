import { Inject, Injectable } from '@nestjs/common';
import { CurrencyCode, parseAmount, settle, toYER } from '@phoneshop/shared';
import { isUniqueViolation } from '../catalog/price';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { lockRows, Tx } from '../common/transaction';
import { ExchangeRatesService } from '../currencies/exchange-rates.service';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { payableCap, purchaseBalance } from './purchase-balance';

export type Purpose = 'PURCHASE' | 'EXPENSE' | 'BUYBACK';
/** `documentId` is a purchase, an expense or a buyback transaction, by purpose. `amount` is in the disbursement currency. */
export interface Line { documentId: string; amount: string }
export interface NewDisbursement {
  method: 'CASH' | 'BANK_TRANSFER'; currencyCode: CurrencyCode; amount: string; purpose: Purpose; allocations: Line[];
  transfer?: { bankAccountId: string; transactionReference: string; transferredAt: string };
}

const invalid = (key: string) => new DomainError('VALIDATION_FAILED', 400, { key });
const sum = (values: Prisma.Decimal[]) => values.reduce((a, b) => a.plus(b), new Prisma.Decimal(0));

@Injectable()
export class DisbursementsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(ExchangeRatesService) private readonly rates: ExchangeRatesService) {}

  private lines(input: Line[], currency: CurrencyCode) {
    const lines = input.map((l) => {
      const amount = parseAmount(l.amount, currency);
      if (!amount) throw invalid('amount');
      return { documentId: l.documentId, amount: new Prisma.Decimal(amount) };
    }).sort((a, b) => (a.documentId < b.documentId ? -1 : 1));
    if (!lines.length || new Set(lines.map((l) => l.documentId)).size !== lines.length) throw invalid('allocations');
    return lines;
  }

  /** Locks the documents in id order; returns what each may still be paid, in its own currency. */
  private async documents(tx: Tx, purpose: Purpose, ids: string[]) {
    if (purpose === 'PURCHASE') {
      await lockRows(tx, 'purchases', ids);
      const rows = await tx.purchase.findMany({ where: { id: { in: ids } } });
      if (rows.length !== ids.length) throw new DomainError('NOT_FOUND', 404);
      return Promise.all(rows.map(async (p) => {
        if (['DRAFT', 'CANCELLED'].includes(p.status)) throw new DomainError('PURCHASE_STATE', 409, { status: p.status });
        const { received, paid } = await purchaseBalance(tx, p.id);
        return { id: p.id, currency: p.currencyCode as CurrencyCode, supplierId: p.supplierId as string | null,
          remaining: payableCap(p.status, p.totalAmount, received).minus(paid) };
      }));
    }
    if (purpose === 'BUYBACK') {
      // SRS 9.2: one seller is paid at a time.
      if (ids.length !== 1) throw new DomainError('VALIDATION_FAILED', 400, { key: 'allocations' });
      await lockRows(tx, 'buyback_transactions', ids);
      const rows = await tx.buybackTransaction.findMany({ where: { id: { in: ids } } });
      if (rows.length !== ids.length) throw new DomainError('NOT_FOUND', 404);
      return Promise.all(rows.map(async (b) => {
        if (b.status !== 'COMPLETED') throw new DomainError('BUYBACK_STATE', 409);
        const paid = await tx.buybackPaymentAllocation.aggregate({ _sum: { documentCurrencyAmount: true },
          where: { buybackTransactionId: b.id, reversedAt: null } });
        return { id: b.id, currency: b.currencyCode as CurrencyCode, supplierId: null as string | null,
          remaining: b.agreedAmount.minus(paid._sum.documentCurrencyAmount ?? 0) };
      }));
    }
    await lockRows(tx, 'expenses', ids);
    const rows = await tx.expense.findMany({ where: { id: { in: ids } }, include: { allocations: { where: { reversedAt: null } } } });
    if (rows.length !== ids.length) throw new DomainError('NOT_FOUND', 404);
    return rows.map((e) => {
      if (e.status !== 'RECORDED') throw new DomainError('EXPENSE_STATE', 409);
      return { id: e.id, currency: e.currencyCode as CurrencyCode, supplierId: null as string | null,
        remaining: e.amount.minus(sum(e.allocations.map((a) => a.documentCurrencyAmount))) };
    });
  }

  /** SRS 4.1, 7.3: allocates under the document locks, at the dollar rate of the payment time. */
  private async allocateLines(tx: Tx, d: { id: string; purpose: string; currencyCode: string; paidAt: Date },
    lines: { documentId: string; amount: Prisma.Decimal }[], docs: Awaited<ReturnType<DisbursementsService['documents']>>) {
    const currency = d.currencyCode as CurrencyCode;
    const usdRate = docs.some((x) => x.currency !== currency) ? await this.rates.rateAt('USD', d.paidAt, tx) : '1';
    for (const line of lines) {
      const doc = docs.find((x) => x.id === line.documentId)!;
      const settled = settle(doc.remaining.toFixed(), line.amount.toFixed(), currency, doc.currency, usdRate);
      if (!settled) throw new DomainError('OVER_ALLOCATION', 409, { documentId: doc.id });
      if (settled.isZero()) throw invalid('amount');
      const data = { disbursementId: d.id, allocatedAmount: line.amount, documentCurrencyAmount: settled.toFixed(), exchangeRate: usdRate };
      if (d.purpose === 'PURCHASE') await tx.purchasePaymentAllocation.create({ data: { ...data, purchaseId: doc.id } });
      else if (d.purpose === 'BUYBACK') await tx.buybackPaymentAllocation.create({ data: { ...data, buybackTransactionId: doc.id } });
      else await tx.expensePaymentAllocation.create({ data: { ...data, expenseId: doc.id } });
    }
  }

  /** SRS 7.5, 12.2: the shop executes it, so it is confirmed at once and moves money once. */
  async record(userId: string, key: string, input: NewDisbursement) {
    const { method, currencyCode, purpose } = input;
    try {
      return await this.idem.run({ actorKey: userId, scope: 'disbursement.record', key, payload: input }, async (tx) => {
        const lines = this.lines(input.allocations, currencyCode);
        const amount = parseAmount(input.amount, currencyCode);
        if (!amount || !sum(lines.map((l) => l.amount)).eq(amount)) throw new DomainError('ALLOCATION_MISMATCH', 409);
        if ((method === 'BANK_TRANSFER') !== !!input.transfer) throw invalid('transfer');
        const paidAt = input.transfer ? new Date(input.transfer.transferredAt) : new Date();
        if (Number.isNaN(paidAt.getTime()) || paidAt.getTime() > Date.now() + 60_000) throw invalid('transferredAt');
        const docs = await this.documents(tx, purpose, lines.map((l) => l.documentId));
        const suppliers = new Set(docs.map((d) => d.supplierId));
        if (suppliers.size !== 1) throw new DomainError('SUPPLIER_MISMATCH', 409);
        if (input.transfer && !(await tx.bankAccount.findFirst({ where: { id: input.transfer.bankAccountId, isActive: true } })))
          throw new DomainError('NOT_FOUND', 404);
        const exchangeRate = await this.rates.rateAt(currencyCode, paidAt, tx);
        const { id: branchId } = await tx.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
        const d = await tx.disbursement.create({ data: { branchId, createdBy: userId, method, purpose, supplierId: [...suppliers][0],
          amount, currencyCode, exchangeRate, amountYER: toYER(amount, currencyCode, exchangeRate).toFixed(), paidAt,
          bankAccountId: input.transfer?.bankAccountId, transactionReference: input.transfer?.transactionReference.trim() } });
        await this.allocateLines(tx, d, lines, docs);
        await tx.moneyMovement.create({ data: { disbursementId: d.id, branchId, performedBy: userId, direction: 'OUT', method,
          originalAmount: d.amount, currencyCode, exchangeRate, amountYER: d.amountYER, occurredAt: paidAt } });
        await this.audit.record(tx, { userId, action: 'disbursement.record', entityType: 'disbursement', entityId: d.id, after: input });
        return { id: d.id, status: d.status };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('TRANSFER_REFERENCE_TAKEN', 409);
      throw e;
    }
  }

  private async locked(tx: Tx, id: string) {
    await lockRows(tx, 'disbursements', [id]);
    const d = await tx.disbursement.findUnique({ where: { id },
      include: { purchaseAllocations: { where: { reversedAt: null } }, expenseAllocations: { where: { reversedAt: null } }, buybackAllocations: { where: { reversedAt: null } } } });
    if (!d) throw new DomainError('NOT_FOUND', 404);
    if (d.status !== 'CONFIRMED') throw new DomainError('DISBURSEMENT_STATE', 409);
    return d;
  }

  /** Supplier credit (advance released by a cancel, close or reversal) goes to another order of the same supplier. */
  allocate(userId: string, key: string, id: string, input: Line[]) {
    return this.idem.run({ actorKey: userId, scope: `disbursement.allocate:${id}`, key, payload: input }, async (tx) => {
      const d = await this.locked(tx, id);
      if (d.purpose !== 'PURCHASE') throw new DomainError('OVER_ALLOCATION', 409);
      const lines = this.lines(input, d.currencyCode as CurrencyCode);
      const docs = await this.documents(tx, 'PURCHASE', lines.map((l) => l.documentId));
      if (docs.some((x) => x.supplierId !== d.supplierId)) throw new DomainError('SUPPLIER_MISMATCH', 409);
      // Read after the document locks, so a concurrent release cannot be double counted.
      const used = await tx.purchasePaymentAllocation.aggregate({ _sum: { allocatedAmount: true }, where: { disbursementId: id, reversedAt: null } });
      if (sum(lines.map((l) => l.amount)).gt(d.amount.minus(used._sum.allocatedAmount ?? 0))) throw new DomainError('OVER_ALLOCATION', 409);
      await this.allocateLines(tx, d, lines, docs);
      await this.audit.record(tx, { userId, action: 'disbursement.allocate', entityType: 'disbursement', entityId: id, after: { allocations: input } });
      return { id };
    });
  }

  /** SRS 14.12: the original stays; allocations are reversed and an opposite movement is added. */
  reverse(userId: string, key: string, id: string, reason: string) {
    return this.idem.run({ actorKey: userId, scope: `disbursement.reverse:${id}`, key, payload: { reason } }, async (tx) => {
      const d = await this.locked(tx, id);
      await lockRows(tx, 'purchases', [...new Set(d.purchaseAllocations.map((a) => a.purchaseId))]);
      await lockRows(tx, 'expenses', d.expenseAllocations.map((a) => a.expenseId));
      await lockRows(tx, 'buyback_transactions', d.buybackAllocations.map((a) => a.buybackTransactionId));
      const data = { reversedAt: new Date(), reversedBy: userId, reversalReason: reason };
      await tx.purchasePaymentAllocation.updateMany({ where: { disbursementId: id, reversedAt: null }, data });
      await tx.expensePaymentAllocation.updateMany({ where: { disbursementId: id, reversedAt: null }, data });
      await tx.buybackPaymentAllocation.updateMany({ where: { disbursementId: id, reversedAt: null }, data });
      await tx.disbursement.update({ where: { id }, data: { status: 'REVERSED', ...data } });
      // SRS 7.4: the customer is still owed, so a reversed refund is opened again.
      const refund = await tx.refund.findUnique({ where: { disbursementId: id } });
      if (refund) {
        await tx.refund.update({ where: { id: refund.id }, data: { status: 'REVERSED' } });
        const { paymentId, salesReturnId, amount, currencyCode } = refund;
        await tx.refund.create({ data: { paymentId, salesReturnId, amount, currencyCode, reason: refund.reason, createdBy: userId } });
      }
      const { id: reversesId, ...copy } = await tx.moneyMovement.findFirstOrThrow({ where: { disbursementId: id, reversesId: null } });
      await tx.moneyMovement.create({ data: { ...copy, reversesId, direction: 'IN', performedBy: userId, occurredAt: new Date() } });
      await this.audit.record(tx, { userId, action: 'disbursement.reverse', entityType: 'disbursement', entityId: id,
        before: { status: 'CONFIRMED' }, after: { status: 'REVERSED', reason } });
      return { id, status: 'REVERSED' };
    });
  }

  async list(page: number) {
    const rows = await this.prisma.disbursement.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 50,
      include: { purchaseAllocations: { where: { reversedAt: null } }, expenseAllocations: { where: { reversedAt: null } }, buybackAllocations: { where: { reversedAt: null } } } });
    const suppliers = await this.prisma.supplier.findMany({ where: { id: { in: rows.flatMap((r) => r.supplierId ?? []) } } });
    return rows.map((d) => {
      const used = sum([...d.purchaseAllocations, ...d.expenseAllocations, ...d.buybackAllocations].map((a) => a.allocatedAmount));
      return { id: d.id, method: d.method, status: d.status, purpose: d.purpose, amount: d.amount.toFixed(), currencyCode: d.currencyCode,
        paidAt: d.paidAt, transactionReference: d.transactionReference, supplierId: d.supplierId,
        supplier: suppliers.find((s) => s.id === d.supplierId)?.name ?? null,
        unallocatedAmount: d.status === 'CONFIRMED' && d.purpose !== 'REFUND' ? d.amount.minus(used).toFixed() : '0' };
    });
  }
}
