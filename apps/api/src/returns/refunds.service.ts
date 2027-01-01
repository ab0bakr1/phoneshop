import { Inject, Injectable } from '@nestjs/common';
import { CurrencyCode, parseAmount, toYER } from '@phoneshop/shared';
import { heldByRefunds } from '../billing/payments.service';
import { isUniqueViolation } from '../catalog/price';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { lockRows, Tx } from '../common/transaction';
import { ExchangeRatesService } from '../currencies/exchange-rates.service';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** The currency is always the payment's (SRS 11.2); the employee chooses only how the money leaves. */
export interface Payout {
  method: 'CASH' | 'BANK_TRANSFER';
  transfer?: { bankAccountId: string; transactionReference: string; transferredAt: string };
}

@Injectable()
export class RefundsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(ExchangeRatesService) private readonly rates: ExchangeRatesService) {}

  private async once<T>(userId: string, scope: string, key: string, payload: unknown, work: (tx: Tx) => Promise<T>) {
    try {
      return await this.idem.run({ actorKey: userId, scope, key, payload }, work);
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('TRANSFER_REFERENCE_TAKEN', 409);
      throw e;
    }
  }

  execute(userId: string, key: string, id: string, payout: Payout) {
    return this.once(userId, `refund.execute:${id}`, key, payout, async (tx) => {
      await lockRows(tx, 'refunds', [id]);
      return this.pay(tx, userId, id, payout);
    });
  }

  /** SRS 7.4: money left unallocated by a cancelled invoice goes back without a return. */
  fromCredit(userId: string, key: string, paymentId: string, input: Payout & { amount: string; reason: string }) {
    return this.once(userId, `refund.credit:${paymentId}`, key, input, async (tx) => {
      await lockRows(tx, 'payments', [paymentId]);
      const p = await tx.payment.findUnique({ where: { id: paymentId }, include: { allocations: { where: { reversedAt: null } } } });
      if (!p) throw new DomainError('NOT_FOUND', 404);
      if (p.status !== 'CONFIRMED') throw new DomainError('PAYMENT_STATE', 409, { status: p.status });
      const amount = parseAmount(input.amount, p.currencyCode as CurrencyCode);
      if (!amount) throw new DomainError('VALIDATION_FAILED', 400, { key: 'amount' });
      const held = (await heldByRefunds(tx, [paymentId])).get(paymentId) ?? new Prisma.Decimal(0);
      const credit = p.allocations.reduce((left, a) => left.minus(a.allocatedAmount), p.amount.minus(held));
      if (credit.lt(amount)) throw new DomainError('OVER_REFUND', 409);
      const row = await tx.refund.create({ data: { paymentId, amount, currencyCode: p.currencyCode, reason: input.reason, createdBy: userId } });
      return this.pay(tx, userId, row.id, input);
    });
  }

  /** SRS 4.1, 7.5, 12.2: a real outgoing movement, valued at the rate of the day it happens. */
  private async pay(tx: Tx, userId: string, id: string, { method, transfer }: Payout) {
    const refund = await tx.refund.findUnique({ where: { id } });
    if (!refund) throw new DomainError('NOT_FOUND', 404);
    if (refund.status !== 'PENDING') throw new DomainError('REFUND_STATE', 409, { status: refund.status });
    if ((method === 'BANK_TRANSFER') !== !!transfer) throw new DomainError('VALIDATION_FAILED', 400, { key: 'transfer' });
    const paidAt = transfer ? new Date(transfer.transferredAt) : new Date();
    if (Number.isNaN(paidAt.getTime()) || paidAt.getTime() > Date.now() + 60_000)
      throw new DomainError('VALIDATION_FAILED', 400, { key: 'transferredAt' });
    if (transfer && !(await tx.bankAccount.findFirst({ where: { id: transfer.bankAccountId, isActive: true } })))
      throw new DomainError('NOT_FOUND', 404);
    const { amount, currencyCode } = refund;
    const currency = currencyCode as CurrencyCode;
    const exchangeRate = await this.rates.rateAt(currency, paidAt, tx);
    const amountYER = toYER(amount.toFixed(), currency, exchangeRate).toFixed();
    const { id: branchId } = await tx.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
    const d = await tx.disbursement.create({ data: { branchId, createdBy: userId, method, purpose: 'REFUND', amount, currencyCode,
      exchangeRate, amountYER, paidAt, bankAccountId: transfer?.bankAccountId,
      transactionReference: transfer?.transactionReference.trim() } });
    await tx.moneyMovement.create({ data: { disbursementId: d.id, branchId, performedBy: userId, direction: 'OUT', method,
      originalAmount: amount, currencyCode, exchangeRate, amountYER, occurredAt: paidAt } });
    await tx.refund.update({ where: { id }, data: { status: 'EXECUTED', disbursementId: d.id, exchangeRate, amountYER } });
    await this.audit.record(tx, { userId, action: 'refund.execute', entityType: 'refund', entityId: id,
      after: { method, transfer, amount: amount.toFixed(), currencyCode, exchangeRate, amountYER } });
    return { id, status: 'EXECUTED', disbursementId: d.id };
  }

  list(status: string | undefined, page: number) {
    return this.prisma.refund.findMany({ where: { status }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: (page - 1) * 50, take: 50 });
  }
}
