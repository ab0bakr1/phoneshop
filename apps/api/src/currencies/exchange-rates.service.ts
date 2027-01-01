import { Inject, Injectable } from '@nestjs/common';
import { CurrencyCode, dec, parseRate, roundMoney, toYER } from '@phoneshop/shared';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import type { Tx } from '../common/transaction';
import { PrismaService } from '../prisma/prisma.service';

export type ForeignCurrency = Exclude<CurrencyCode, 'YER'>;
export interface NewRate { fromCurrency: ForeignCurrency; rate: string; confirmLargeChange?: boolean }
const MAX_CHANGE = '0.10';

@Injectable()
export class ExchangeRatesService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(IdempotencyService) private readonly idempotency: IdempotencyService) {}

  /** SRS 4.1. The rate is effective from approval; the client never chooses the time. */
  approve(actorId: string, key: string, input: NewRate) {
    const rate = parseRate(input.rate);
    if (!rate) throw new DomainError('VALIDATION_FAILED', 400);
    const { fromCurrency, confirmLargeChange = false } = input;
    return this.idempotency.run({ actorKey: `user:${actorId}`, scope: 'exchange-rate.approve', key,
      payload: { fromCurrency, rate, confirmLargeChange } }, async (tx) => {
      // One approval at a time, so each is compared with the rate just before it.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'exchange-rate:' + fromCurrency}))`;
      const last = await tx.exchangeRate.findFirst({ where: { fromCurrency }, orderBy: { effectiveAt: 'desc' } });
      if (last && !confirmLargeChange) {
        const previous = dec(last.rate.toFixed());
        if (dec(rate).minus(previous).abs().gt(previous.times(MAX_CHANGE)))
          throw new DomainError('EXCHANGE_RATE_LARGE_CHANGE', 409, { previousRate: previous.toFixed() });
      }
      const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      // Strictly after the previous one, even within one millisecond.
      const effectiveAt = last && now <= last.effectiveAt ? new Date(last.effectiveAt.getTime() + 1) : now;
      const row = await tx.exchangeRate.create({ data: { fromCurrency, toCurrency: 'YER', rate, approvedBy: actorId, effectiveAt } });
      await this.audit.record(tx, { userId: actorId, action: 'EXCHANGE_RATE_APPROVE', entityType: 'ExchangeRate', entityId: row.id,
        before: last ? { rate: last.rate.toFixed() } : undefined,
        after: { fromCurrency, rate, effectiveAt, confirmLargeChange } });
      return { id: row.id, rate, effectiveAt: effectiveAt.toISOString() };
    });
  }

  /** The rate in force at `at`. Pass the operation's `tx`. */
  async rateAt(currency: CurrencyCode, at: Date = new Date(), tx: Tx = this.prisma): Promise<string> {
    if (currency === 'YER') return '1';
    const row = await tx.exchangeRate.findFirst({ where: { fromCurrency: currency, effectiveAt: { lte: at } },
      orderBy: { effectiveAt: 'desc' } });
    if (!row) throw new DomainError('EXCHANGE_RATE_MISSING', 409);
    return row.rate.toFixed();
  }

  /** The four values every money record stores (SRS 4.1). */
  async snapshot(amount: string, currencyCode: CurrencyCode, at?: Date, tx?: Tx) {
    const exchangeRate = await this.rateAt(currencyCode, at, tx);
    return { currencyCode, amount: roundMoney(amount, currencyCode).toFixed(), exchangeRate,
      amountYER: toYER(amount, currencyCode, exchangeRate).toFixed() };
  }

  async current() {
    const row = await this.prisma.exchangeRate.findFirst({ where: { fromCurrency: 'USD' }, orderBy: { effectiveAt: 'desc' } });
    return { current: row && { fromCurrency: row.fromCurrency, rate: row.rate.toFixed(), effectiveAt: row.effectiveAt } };
  }

  async history(page: number) {
    const rows = await this.prisma.exchangeRate.findMany({ orderBy: [{ effectiveAt: 'desc' }, { id: 'asc' }],
      include: { approver: { select: { fullName: true } } }, skip: (page - 1) * 50, take: 50 });
    return rows.map((r) => ({ id: r.id, fromCurrency: r.fromCurrency, rate: r.rate.toFixed(), effectiveAt: r.effectiveAt,
      approvedBy: r.approver.fullName }));
  }
}
