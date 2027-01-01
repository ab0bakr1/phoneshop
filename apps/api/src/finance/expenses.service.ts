import { Inject, Injectable } from '@nestjs/common';
import { CurrencyCode, ExpenseCategory, parseAmount } from '@phoneshop/shared';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { lockRows, Tx } from '../common/transaction';
import { ExchangeRatesService } from '../currencies/exchange-rates.service';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface NewExpense { category: ExpenseCategory; description: string; amount: string; currencyCode: CurrencyCode; incurredAt: string }

/** What is paid and what is loaded on devices, both in the expense currency. */
export async function expenseUse(db: Tx | PrismaService, ids: string[]) {
  const paid = await db.expensePaymentAllocation.groupBy({ by: ['expenseId'], _sum: { documentCurrencyAmount: true },
    where: { expenseId: { in: ids }, reversedAt: null } });
  // A reversal row carries the expense id and a negative amount, so the sum is the net load.
  const loaded = await db.unitCostAdjustment.groupBy({ by: ['expenseId'], _sum: { amount: true }, where: { expenseId: { in: ids } } });
  const zero = new Prisma.Decimal(0);
  return (id: string) => ({ paid: paid.find((r) => r.expenseId === id)?._sum.documentCurrencyAmount ?? zero,
    loaded: loaded.find((r) => r.expenseId === id)?._sum.amount ?? zero });
}

@Injectable()
export class ExpensesService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(ExchangeRatesService) private readonly rates: ExchangeRatesService) {}

  /** SRS 10.3: recording is not paying, so no money movement (SRS 12.2). */
  create(userId: string, key: string, input: NewExpense) {
    return this.idem.run({ actorKey: userId, scope: 'expense.create', key, payload: input }, async (tx) => {
      const amount = parseAmount(input.amount, input.currencyCode);
      const incurredAt = new Date(input.incurredAt);
      if (!amount) throw new DomainError('VALIDATION_FAILED', 400, { key: 'amount' });
      if (Number.isNaN(incurredAt.getTime()) || incurredAt.getTime() > Date.now() + 60_000)
        throw new DomainError('VALIDATION_FAILED', 400, { key: 'incurredAt' });
      const s = await this.rates.snapshot(amount, input.currencyCode, incurredAt, tx);
      const { id: branchId } = await tx.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
      const row = await tx.expense.create({ data: { branchId, category: input.category, description: input.description,
        amount: s.amount, currencyCode: s.currencyCode, exchangeRate: s.exchangeRate, amountYER: s.amountYER, incurredAt, createdBy: userId } });
      await this.audit.record(tx, { userId, action: 'expense.create', entityType: 'expense', entityId: row.id, after: input });
      return { id: row.id };
    });
  }

  cancel(userId: string, key: string, id: string, reason: string) {
    return this.idem.run({ actorKey: userId, scope: `expense.cancel:${id}`, key, payload: { reason } }, async (tx) => {
      await lockRows(tx, 'expenses', [id]);
      const e = await tx.expense.findUnique({ where: { id } });
      if (!e) throw new DomainError('NOT_FOUND', 404);
      if (e.status !== 'RECORDED') throw new DomainError('EXPENSE_STATE', 409);
      const { paid, loaded } = (await expenseUse(tx, [id]))(id);
      if (!paid.isZero() || !loaded.isZero()) throw new DomainError('EXPENSE_IN_USE', 409);
      await tx.expense.update({ where: { id }, data: { status: 'CANCELLED', cancelledBy: userId, cancelledAt: new Date(), cancellationReason: reason } });
      await this.audit.record(tx, { userId, action: 'expense.cancel', entityType: 'expense', entityId: id, after: { reason } });
      return { id, status: 'CANCELLED' };
    });
  }

  async list(page: number) {
    const rows = await this.prisma.expense.findMany({ orderBy: [{ incurredAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 50 });
    const use = await expenseUse(this.prisma, rows.map((r) => r.id));
    return rows.map((r) => {
      const { paid, loaded } = use(r.id), open = r.status === 'RECORDED';
      return { id: r.id, category: r.category, description: r.description, amount: r.amount.toFixed(), currencyCode: r.currencyCode,
        incurredAt: r.incurredAt, status: r.status, paidAmount: paid.toFixed(), loadedAmount: loaded.toFixed(),
        remainingAmount: open ? r.amount.minus(paid).toFixed() : '0',
        paymentStatus: !open ? null : paid.gte(r.amount) ? 'PAID' : paid.gt(0) ? 'PARTIALLY_PAID' : 'UNPAID' };
    });
  }
}
