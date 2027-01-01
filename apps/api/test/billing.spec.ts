import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID as key } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { settle } from '@phoneshop/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { hashPassword } from '../src/auth/auth.service';
import { InvoiceLine, InvoicesService } from '../src/billing/invoices.service';
import { Method, PaymentsService } from '../src/billing/payments.service';
import { inTransaction } from '../src/common/transaction';
import { ExchangeRatesService } from '../src/currencies/exchange-rates.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { seed } from '../src/seed-data';
import { testSale } from './sale-fixture';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let app: INestApplication, prisma: PrismaService, invoices: InvoicesService, payments: PaymentsService,
  url: string, admin: string, accountId: string;
beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  url = (await app.getUrl()).replace('[::1]', 'localhost');
  prisma = app.get(PrismaService); invoices = app.get(InvoicesService); payments = app.get(PaymentsService);
  await seed(prisma);
  admin = (await prisma.user.create({ data: { fullName: 'A', phoneNormalized: `+9677${randomInt(1e7, 1e8)}`, passwordHash: 'x' } })).id;
  await app.get(ExchangeRatesService).approve(admin, key(), { fromCurrency: 'USD', rate: '537.5', confirmLargeChange: true });
  accountId = (await prisma.bankAccount.create({ data: { bankName: 'B', accountName: 'Shop', accountNumber: key() } })).id;
});
afterAll(() => app.close());

const customer = async () => (await prisma.customer.create({ data: { fullName: 'C', phoneNormalized: `+9677${randomInt(1e7, 1e8)}` } })).id;
const issue = (total: string, currencyCode: 'YER' | 'USD' = 'YER', customerId: string | null = null, extra: Partial<InvoiceLine> = {}) =>
  inTransaction(prisma, async (tx) => invoices.issue(tx, admin, { source: { saleId: await testSale(prisma, admin) }, customerId, currencyCode,
    items: [{ description: 'item', itemType: 'PRODUCT', quantity: 1, unitPrice: total, ...extra }] }));
const pay = (invoiceId: string, amount: string, currencyCode: 'YER' | 'USD' = 'YER', method: Method = 'CASH', k = key()) =>
  payments.record(admin, k, { method, currencyCode, amount, allocations: [{ invoiceId, amount }],
    ...(method === 'BANK_TRANSFER' && { transfer: { bankAccountId: accountId, transactionReference: k, transferredAt: new Date().toISOString() } }) });
const state = async (id: string) => { const i = await invoices.get(id, true); return [i.paymentStatus, i.remainingAmount]; };
const ok = (r: PromiseSettledResult<unknown>[]) => r.filter((x) => x.status === 'fulfilled').length;
const movements = (paymentId: string) => prisma.moneyMovement.findMany({ where: { paymentId }, orderBy: { occurredAt: 'asc' } });

describe('cross-currency settlement (SRS 4.1, 7.3)', () => {
  it('closes exactly within one payable unit and rejects more', () => {
    expect(settle('1000', '1.87', 'USD', 'YER', '537.5')?.toFixed()).toBe('1000');
    expect(settle('1000', '1.88', 'USD', 'YER', '537.5')).toBeNull();
    expect(settle('100', '53750', 'YER', 'USD', '537.5')?.toFixed()).toBe('100');
    expect(settle('100', '10000', 'YER', 'USD', '537.5')?.toFixed()).toBe('18.6');
  });
});

describe('invoices (SRS 6.3, 14.6)', () => {
  it('adds tax after the discount and keeps the rate snapshot', async () => {
    await prisma.systemSetting.upsert({ where: { key: 'tax.ratePercent' }, update: { value: '10' },
      create: { key: 'tax.ratePercent', value: '10', updatedBy: admin } });
    try {
      const { id } = await issue('100', 'USD', null, { quantity: 2, discountAmount: '20' });
      const row = await prisma.invoice.findUniqueOrThrow({ where: { id } });
      expect([row.subtotalAmount, row.discountTotal, row.taxTotal, row.totalAmount, row.totalAmountYER].map((d) => d.toFixed()))
        .toEqual(['200', '20', '18', '198', '106425']);
    } finally { await prisma.systemSetting.update({ where: { key: 'tax.ratePercent' }, data: { value: '0' } }); }
  });

  it('numbers concurrent invoices without gaps, also after a rollback', async () => {
    const number = async () => Number((await issue('10')).invoiceNumber.slice(-6));
    const first = await number();
    await expect(inTransaction(prisma, async (tx) => {
      await invoices.issue(tx, admin, { source: { saleId: await testSale(prisma, admin) }, customerId: null, currencyCode: 'YER',
        items: [{ description: 'x', itemType: 'PRODUCT', quantity: 1, unitPrice: '1' }] });
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    const rest = await Promise.all([number(), number(), number()]);
    expect(rest.sort((a, b) => a - b)).toEqual([first + 1, first + 2, first + 3]);
  });

  it('allows one active invoice per source and no direct edits', async () => {
    const saleId = await testSale(prisma, admin);
    const make = () => inTransaction(prisma, (tx) => invoices.issue(tx, admin, { source: { saleId }, customerId: null,
      currencyCode: 'YER', items: [{ description: 'x', itemType: 'PRODUCT', quantity: 1, unitPrice: '5' }] }));
    const { id } = await make();
    await expect(make()).rejects.toThrow();
    await expect(prisma.invoice.update({ where: { id }, data: { totalAmount: '1' } })).rejects.toThrow();
    await expect(prisma.invoice.delete({ where: { id } })).rejects.toThrow();
    await invoices.cancel(admin, key(), id, 'mistake');
    await expect(make()).resolves.toBeDefined();
  });
});

describe('payments (SRS 7, 12.2, 14.5, 14.7)', () => {
  it('records a partial cash payment once, with one money movement', async () => {
    const { id } = await issue('1000'), k = key();
    const a = await pay(id, '400', 'YER', 'CASH', k);
    expect(await pay(id, '400', 'YER', 'CASH', k)).toEqual(a);
    expect(await state(id)).toEqual(['PARTIALLY_PAID', '600']);
    expect((await movements(a.id)).map((m) => [m.direction, m.amountYER.toFixed()])).toEqual([['IN', '400']]);
  });

  it('never over-allocates under concurrent payments', async () => {
    const { id } = await issue('1000');
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => pay(id, '600')));
    expect(ok(results)).toBe(1);
    expect(await state(id)).toEqual(['PARTIALLY_PAID', '400']);
  });

  it('counts a transfer only after verification, and only once', async () => {
    const { id } = await issue('1000');
    const a = await pay(id, '1000', 'YER', 'BANK_TRANSFER'), b = await pay(id, '1000', 'YER', 'BANK_TRANSFER');
    expect(await state(id)).toEqual(['UNPAID', '1000']);
    expect(await movements(a.id)).toHaveLength(0);
    const results = await Promise.allSettled([payments.verify(admin, key(), a.id, {}), payments.verify(admin, key(), b.id, {})]);
    expect(ok(results)).toBe(1);
    expect(await state(id)).toEqual(['PAID', '0']);
    // The second transfer really arrived: it can be kept as credit, explicitly.
    const loser = results[0].status === 'rejected' ? a.id : b.id;
    await expect(payments.verify(admin, key(), loser, { keepExcessAsCredit: true })).resolves.toMatchObject({ unallocatedAmount: '1000' });
    expect(await movements(loser)).toHaveLength(1);
  });

  it('allocates only what is owed from a transfer that is too large', async () => {
    const { id } = await issue('1000');
    const p = await pay(id, '10', 'USD', 'BANK_TRANSFER');
    await expect(payments.verify(admin, key(), p.id, {})).rejects.toThrow('OVER_ALLOCATION');
    await expect(payments.verify(admin, key(), p.id, { keepExcessAsCredit: true })).resolves.toMatchObject({ unallocatedAmount: '8.13' });
    expect(await state(id)).toEqual(['PAID', '0']);
  });

  it('rejects a repeated transaction reference until the first is rejected', async () => {
    const { id } = await issue('1000'), reference = key();
    const send = () => payments.record(admin, key(), { method: 'BANK_TRANSFER', currencyCode: 'YER', amount: '100',
      allocations: [{ invoiceId: id, amount: '100' }],
      transfer: { bankAccountId: accountId, transactionReference: reference, transferredAt: new Date().toISOString() } });
    const first = await send();
    await expect(send()).rejects.toThrow('TRANSFER_REFERENCE_TAKEN');
    await payments.reject(admin, key(), first.id, 'not received');
    await expect(send()).resolves.toBeDefined();
  });

  it('splits one payment only across invoices of the same customer', async () => {
    const c = await customer();
    const [a, b, other] = [await issue('100', 'YER', c), await issue('100', 'YER', c), await issue('100', 'YER', await customer())];
    const split = (x: string, y: string, amount = '150') => payments.record(admin, key(), { method: 'CASH', currencyCode: 'YER', amount,
      allocations: [{ invoiceId: x, amount: '100' }, { invoiceId: y, amount: '50' }] });
    await expect(split(a.id, other.id)).rejects.toThrow('CUSTOMER_MISMATCH');
    await expect(split(a.id, b.id, '200')).rejects.toThrow('ALLOCATION_MISMATCH');
    await split(a.id, b.id);
    expect(await state(b.id)).toEqual(['PARTIALLY_PAID', '50']);
  });

  it('keeps money as credit on cancel, reallocates it, then reverses without deleting', async () => {
    const c = await customer(), old = await issue('500', 'YER', c);
    const p = await pay(old.id, '500');
    await invoices.cancel(admin, key(), old.id, 'price changed');
    const next = await issue('700', 'YER', c);
    await expect(payments.allocate(admin, key(), p.id, [{ invoiceId: next.id, amount: '501' }])).rejects.toThrow('OVER_ALLOCATION');
    await payments.allocate(admin, key(), p.id, [{ invoiceId: next.id, amount: '500' }]);
    expect(await state(next.id)).toEqual(['PARTIALLY_PAID', '200']);
    await payments.reverse(admin, key(), p.id, 'entered twice');
    expect(await state(next.id)).toEqual(['UNPAID', '700']);
    expect((await movements(p.id)).map((m) => m.direction)).toEqual(['IN', 'OUT']);
    expect(await prisma.paymentAllocation.count({ where: { paymentId: p.id } })).toBe(2);
    await expect(payments.reverse(admin, key(), p.id, 'again')).rejects.toThrow('PAYMENT_STATE');
    await expect(prisma.moneyMovement.deleteMany({ where: { paymentId: p.id } })).rejects.toThrow();
  });
});

describe('billing permissions over HTTP (SRS 3.4)', () => {
  async function signIn(role: string) {
    const phone = `7${randomInt(1e7, 1e8)}`;
    const r = await prisma.role.findUniqueOrThrow({ where: { code: role } });
    await prisma.user.create({ data: { fullName: role, phoneNormalized: `+967${phone}`, passwordHash: await hashPassword('password-123'),
      roles: { create: { roleId: r.id } } } });
    const res = await fetch(`${url}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone, password: 'password-123', clientType: 'MOBILE' }) });
    const { accessToken } = (await res.json()) as { accessToken: string };
    return (method: string, path: string, body?: object) => fetch(url + path, { method, body: body && JSON.stringify(body),
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', 'idempotency-key': key() } });
  }

  it('lets sales record but not verify or reverse, and hides invoices from a technician', async () => {
    const sales = await signIn('SALES'), tech = await signIn('TECHNICIAN'), accountant = await signIn('ACCOUNTANT');
    const { id } = await issue('100', 'YER', null, { unitCostSnapshot: '60' });
    expect((await tech('GET', '/invoices')).status).toBe(403);
    expect(JSON.stringify(await (await sales('GET', `/invoices/${id}`)).json())).not.toContain('unitCostSnapshot');
    const res = await sales('POST', '/payments', { method: 'BANK_TRANSFER', currencyCode: 'YER', amount: '100',
      allocations: [{ invoiceId: id, amount: '100' }],
      transfer: { bankAccountId: accountId, transactionReference: key(), transferredAt: new Date().toISOString() } });
    expect(res.status).toBe(201);
    const p = (await res.json()) as { id: string };
    expect((await sales('POST', `/payments/${p.id}/verify`, {})).status).toBe(403);
    expect((await accountant('POST', `/payments/${p.id}/verify`, {})).status).toBe(200);
    expect((await accountant('POST', `/payments/${p.id}/reverse`, { reason: 'mistake' })).status).toBe(403);
  });
});
