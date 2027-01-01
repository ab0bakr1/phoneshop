import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID as key } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { hashPassword } from '../src/auth/auth.service';
import { InvoicesService } from '../src/billing/invoices.service';
import { PaymentsService } from '../src/billing/payments.service';
import { ExchangeRatesService } from '../src/currencies/exchange-rates.service';
import { DisbursementsService } from '../src/finance/disbursements.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RefundsService } from '../src/returns/refunds.service';
import { ReturnsService } from '../src/returns/returns.service';
import { SalesService } from '../src/sales/sales.service';
import { StockService } from '../src/stock/stock.service';
import { seed } from '../src/seed-data';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let app: INestApplication, prisma: PrismaService, sales: SalesService, stock: StockService, returns: ReturnsService,
  refunds: RefundsService, payments: PaymentsService, invoices: InvoicesService, disbursements: DisbursementsService,
  rates: ExchangeRatesService, admin: string;
const all = new Set(['payments.record_cash', 'discounts.grant']);
const resetSettings = () => prisma.systemSetting.deleteMany({ where: { key: { in: ['tax.ratePercent', 'returns.windowDays'] } } });

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.init();
  prisma = app.get(PrismaService); sales = app.get(SalesService); stock = app.get(StockService);
  returns = app.get(ReturnsService); refunds = app.get(RefundsService); payments = app.get(PaymentsService);
  invoices = app.get(InvoicesService); disbursements = app.get(DisbursementsService); rates = app.get(ExchangeRatesService);
  await seed(prisma);
  await resetSettings();
  admin = (await prisma.user.create({ data: { fullName: 'R', phoneNormalized: `+9677${randomInt(1e7, 1e8)}`, passwordHash: 'x' } })).id;
});
afterAll(async () => { await resetSettings(); await app.close(); });

/** Approved rates are append-only and dated by the database. */
const rate = (value: string) => prisma.exchangeRate.create({ data: { fromCurrency: 'USD', toCurrency: 'YER', rate: value, approvedBy: admin, effectiveAt: new Date() } });

async function goods(type: 'PHONE' | 'ACCESSORY', quantity = 1, price = '1000') {
  const category = await prisma.category.create({ data: { name: key() } });
  const brand = await prisma.brand.create({ data: { name: key() } });
  const product = await prisma.product.create({ data: { name: 'P', productType: type, categoryId: category.id, brandId: brand.id } });
  const variant = await prisma.productVariant.create({ data: { productId: product.id, sku: key(), salePrice: price, currencyCode: 'YER' } });
  const imei = String(randomInt(1e13, 1e14));
  const { productUnitId } = await stock.opening(admin, key(), { variantId: variant.id, reason: 'test', unitCost: '600', currencyCode: 'YER',
    ...(type === 'PHONE' ? { imei } : { quantity }) });
  return { variantId: variant.id, productUnitId: productUnitId ?? undefined };
}
const cash = (amount: string) => [{ method: 'CASH' as const, currencyCode: 'YER' as const, amount }];
const customer = async () => (await prisma.customer.create({ data: { fullName: 'C', phoneNormalized: `+9677${randomInt(1e7, 1e8)}` } })).id;

async function sold(item: { variantId: string; productUnitId?: string }, quantity = 1, paid = String(1000 * quantity), customerId?: string) {
  const sale = await sales.create(admin, all, key(), { currencyCode: 'YER', customerId,
    items: [{ ...item, quantity, warrantyDays: 30 }], payments: paid === '0' ? [] : cash(paid) });
  const line = await prisma.saleItem.findFirstOrThrow({ where: { saleId: sale.id } });
  return { ...sale, saleItemId: line.id };
}
type Sold = Awaited<ReturnType<typeof sold>>;
const request = (s: Sold, quantity = 1, k = key()) =>
  returns.create(admin, k, { saleId: s.id, reason: 'faulty', items: [{ saleItemId: s.saleItemId, quantity }] });
async function accept(returnId: string, restockDecision: 'RESTOCK' | 'DAMAGED' = 'RESTOCK', k = key()) {
  const { items } = await returns.get(returnId);
  return returns.accept(admin, k, returnId, { items: items.map((i) => ({ id: i.id, itemCondition: 'checked', restockDecision })) });
}
const giveBack = async (s: Sold, quantity = 1) => accept((await request(s, quantity)).id);
const unit = async (id: string) => (await prisma.productUnit.findUniqueOrThrow({ where: { id } })).status;
const onHand = async (variantId: string) => (await prisma.inventory.findFirstOrThrow({ where: { variantId } })).quantity.toFixed();
const bill = (s: Sold) => invoices.get(s.invoiceId, false);
const pending = (returnId: string) => prisma.refund.findMany({ where: { salesReturnId: returnId, status: 'PENDING' } });
const ok = (r: PromiseSettledResult<unknown>[]) => r.filter((x) => x.status === 'fulfilled').length;

describe('quantities and stock (SRS 11.2, 14.3)', () => {
  it('never returns more than was sold, even concurrently, and counts open requests', async () => {
    const s = await sold(await goods('ACCESSORY', 5), 3);
    expect(ok(await Promise.allSettled([request(s, 2), request(s, 2)]))).toBe(1);
    await expect(request(s, 2)).rejects.toMatchObject({ code: 'RETURN_QUANTITY' });
    await request(s, 1);
  });

  it('frees the quantity of a rejected or cancelled return', async () => {
    const s = await sold(await goods('ACCESSORY', 1));
    await returns.reject(admin, key(), (await request(s)).id, 'not faulty');
    await returns.cancel(admin, key(), (await request(s)).id, 'changed mind');
    await request(s);
  });

  it('changes nothing before inspection', async () => {
    const item = await goods('ACCESSORY', 5), s = await sold(item, 2);
    await request(s, 2);
    expect(await onHand(item.variantId)).toBe('3');
    expect(await bill(s)).toMatchObject({ returnedAmount: '0', paidAmount: '2000' });
  });

  it('accepts once under concurrency and restocks once', async () => {
    const item = await goods('ACCESSORY', 5), s = await sold(item, 2);
    const { id } = await request(s, 2);
    expect(ok(await Promise.allSettled([accept(id), accept(id)]))).toBe(1);
    expect(await onHand(item.variantId)).toBe('5');
    expect(await pending(id)).toHaveLength(1);
  });

  it('replays the same accept request', async () => {
    const s = await sold(await goods('ACCESSORY', 5)), { id } = await request(s), k = key();
    expect(await accept(id, 'RESTOCK', k)).toEqual(await accept(id, 'RESTOCK', k));
    expect(await pending(id)).toHaveLength(1);
  });

  it('keeps damaged pieces out of stock', async () => {
    const item = await goods('ACCESSORY', 5), s = await sold(item, 2);
    await accept((await request(s, 2)).id, 'DAMAGED');
    expect(await onHand(item.variantId)).toBe('3');
  });

  it('puts a good device back, reopens its cost cycle, voids the warranty and allows a resale', async () => {
    const phone = await goods('PHONE'), s = await sold(phone);
    await giveBack(s);
    expect(await unit(phone.productUnitId!)).toBe('AVAILABLE');
    expect(await prisma.productUnitAcquisition.count({ where: { productUnitId: phone.productUnitId, endedAt: null } })).toBe(1);
    expect((await prisma.warranty.findUniqueOrThrow({ where: { saleItemId: s.saleItemId } })).voidedAt).not.toBeNull();
    await sold(phone);
    await expect(request(s)).rejects.toMatchObject({ code: 'RETURN_QUANTITY' });
  });

  it('writes off a damaged device', async () => {
    const phone = await goods('PHONE'), s = await sold(phone);
    await accept((await request(s)).id, 'DAMAGED');
    expect(await unit(phone.productUnitId!)).toBe('WRITTEN_OFF');
    await expect(sold(phone)).rejects.toMatchObject({ code: 'STOCK_UNAVAILABLE' });
    const moves = await prisma.stockMovement.findMany({ where: { sourceType: 'SALES_RETURN', productUnitId: phone.productUnitId } });
    expect(moves.map((m) => m.quantity.toNumber()).sort()).toEqual([-1, 1]);
  });

  it('keeps the warranty on a partial return', async () => {
    const s = await sold(await goods('ACCESSORY', 5), 2);
    await giveBack(s);
    expect((await prisma.warranty.findUniqueOrThrow({ where: { saleItemId: s.saleItemId } })).voidedAt).toBeNull();
  });

  it('blocks cancelling a sale that has a return', async () => {
    const s = await sold(await goods('ACCESSORY', 5), 2);
    await giveBack(s);
    await expect(sales.cancel(admin, key(), s.id, { reason: 'wrong', goodsReturned: true })).rejects.toMatchObject({ code: 'SALE_HAS_RETURN' });
  });

  it('honours the return window', async () => {
    const s = await sold(await goods('ACCESSORY', 1));
    await prisma.systemSetting.create({ data: { key: 'returns.windowDays', value: '3', updatedBy: admin } });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(Date.now() + 10 * 86_400_000));
      await expect(request(s)).rejects.toMatchObject({ code: 'RETURN_WINDOW' });
    } finally { vi.useRealTimers(); await resetSettings(); }
    await request(s);
  });
});

describe('money (SRS 4.1, 7.4, 11.2)', () => {
  it('rounds cumulatively so the parts equal the line total', async () => {
    const s = await sales.create(admin, all, key(), { currencyCode: 'YER', orderDiscount: '2000',
      items: [{ ...(await goods('ACCESSORY', 3)), quantity: 3 }], payments: cash('1000') });
    const line = await prisma.saleItem.findFirstOrThrow({ where: { saleId: s.id } });
    const values = [];
    for (let i = 0; i < 3; i++) values.push((await giveBack({ ...s, saleItemId: line.id })).totalAmount);
    expect(values).toEqual(['333', '334', '333']);
  });

  it('lowers the debt first and refunds only what is above it', async () => {
    const s = await sold(await goods('ACCESSORY', 5), 3, '1500', await customer());
    expect((await giveBack(s)).refunds).toEqual([]);
    expect(await bill(s)).toMatchObject({ returnedAmount: '1000', paidAmount: '1500', remainingAmount: '500' });
    expect((await giveBack(s)).refunds.map((r) => r.amount)).toEqual(['500']);
    expect(await bill(s)).toMatchObject({ paidAmount: '1000', remainingAmount: '0', paymentStatus: 'PAID' });
  });

  it('does not let a later payment exceed the lowered debt', async () => {
    const s = await sold(await goods('ACCESSORY', 5), 2, '0', await customer());
    await giveBack(s);
    const pay = (amount: string) => payments.record(admin, key(), { method: 'CASH', currencyCode: 'YER', amount,
      allocations: [{ invoiceId: s.invoiceId, amount }] });
    await expect(pay('1001')).rejects.toMatchObject({ code: 'OVER_ALLOCATION' });
    await pay('1000');
  });

  it('refunds the newest payment first', async () => {
    const s = await sold(await goods('ACCESSORY', 5), 2, '800', await customer());
    const newest = await payments.record(admin, key(), { method: 'CASH', currencyCode: 'YER', amount: '1200',
      allocations: [{ invoiceId: s.invoiceId, amount: '1200' }] });
    const first = await giveBack(s);
    expect(first.refunds).toEqual([{ paymentId: newest.id, amount: '1000', currencyCode: 'YER' }]);
    expect((await giveBack(s)).refunds.map((r) => r.amount).sort()).toEqual(['200', '800']);
  });

  it('returns dollars at the original rate and books the day rate', async () => {
    await rate('530');
    const s = await sold(await goods('PHONE', 1, '53000'), 1, '0', await customer());
    await payments.record(admin, key(), { method: 'CASH', currencyCode: 'USD', amount: '100',
      allocations: [{ invoiceId: s.invoiceId, amount: '100' }] });
    await rate('540');
    const { id } = await request(s);
    expect((await accept(id)).refunds).toMatchObject([{ amount: '100', currencyCode: 'USD' }]);
    const [refund] = await pending(id);
    await refunds.execute(admin, key(), refund.id, { method: 'CASH' });
    const done = await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } });
    expect([done.exchangeRate!.toFixed(), done.amountYER!.toFixed()]).toEqual(['540', '54000']);
  });

  it('splits a dollar allocation without losing a cent', async () => {
    await rate('530');
    const s = await sold(await goods('ACCESSORY', 3, '17667'), 3, '0', await customer());
    await payments.record(admin, key(), { method: 'CASH', currencyCode: 'USD', amount: '100',
      allocations: [{ invoiceId: s.invoiceId, amount: '100' }] });
    let back = 0;
    for (let i = 0; i < 3; i++) back += Number((await giveBack(s)).refunds[0].amount) * 100;
    expect(Math.round(back)).toBe(10000);
    expect(await bill(s)).toMatchObject({ paidAmount: '0', remainingAmount: '0' });
  });

  it('pays a refund once, with one outgoing movement', async () => {
    const s = await sold(await goods('ACCESSORY', 1));
    const { id } = await request(s);
    await accept(id);
    const [r] = await pending(id);
    expect(ok(await Promise.allSettled([refunds.execute(admin, key(), r.id, { method: 'CASH' }),
      refunds.execute(admin, key(), r.id, { method: 'CASH' })]))).toBe(1);
    const d = (await prisma.refund.findUniqueOrThrow({ where: { id: r.id } })).disbursementId!;
    expect(await prisma.moneyMovement.findMany({ where: { disbursementId: d } })).toMatchObject([{ direction: 'OUT' }]);
  });

  it('opens a new pending refund when an executed one is reversed', async () => {
    const s = await sold(await goods('ACCESSORY', 1));
    const { id } = await request(s);
    await accept(id);
    const [r] = await pending(id);
    const { disbursementId } = await refunds.execute(admin, key(), r.id, { method: 'CASH' });
    await disbursements.reverse(admin, key(), disbursementId, 'cash not handed over');
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('REVERSED');
    expect(await pending(id)).toHaveLength(1);
  });

  it('never allocates or reverses money that is owed back', async () => {
    const buyer = await customer();
    const s = await sold(await goods('ACCESSORY', 1), 1, '1000', buyer);
    const other = await sold(await goods('ACCESSORY', 1), 1, '0', buyer);
    const { paymentId } = await prisma.paymentAllocation.findFirstOrThrow({ where: { invoiceId: s.invoiceId } });
    await giveBack(s);
    await expect(payments.allocate(admin, key(), paymentId, [{ invoiceId: other.invoiceId, amount: '1' }]))
      .rejects.toMatchObject({ code: 'OVER_ALLOCATION' });
    await expect(payments.reverse(admin, key(), paymentId, 'mistake')).rejects.toMatchObject({ code: 'PAYMENT_HAS_REFUND' });
  });

  it('refunds the credit of a cancelled sale once, without a return', async () => {
    const s = await sold(await goods('ACCESSORY', 1));
    const { paymentId } = await prisma.paymentAllocation.findFirstOrThrow({ where: { invoiceId: s.invoiceId } });
    await sales.cancel(admin, key(), s.id, { reason: 'entry mistake', goodsReturned: true });
    const give = (amount: string) => refunds.fromCredit(admin, key(), paymentId, { amount, reason: 'cancelled', method: 'CASH' });
    await expect(give('1001')).rejects.toMatchObject({ code: 'OVER_REFUND' });
    expect(ok(await Promise.allSettled([give('1000'), give('1000')]))).toBe(1);
  });

  it('keeps refunds and accepted returns immutable in the database', async () => {
    const s = await sold(await goods('ACCESSORY', 1));
    const { id } = await request(s);
    await accept(id);
    await expect(prisma.refund.deleteMany({ where: { salesReturnId: id } })).rejects.toThrow();
    await expect(prisma.salesReturn.update({ where: { id }, data: { status: 'CANCELLED' } })).rejects.toThrow();
  });
});

describe('returns permissions over HTTP (SRS 3.4)', () => {
  let url: string;
  beforeAll(async () => { await app.listen(0); url = (await app.getUrl()).replace('[::1]', 'localhost'); });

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

  it('splits creating, inspecting and paying between roles', async () => {
    const seller = await signIn('SALES'), tech = await signIn('TECHNICIAN'), accountant = await signIn('ACCOUNTANT');
    const s = await sold(await goods('ACCESSORY', 1));
    const body = { saleId: s.id, reason: 'faulty', items: [{ saleItemId: s.saleItemId, quantity: 1 }] };
    expect((await tech('POST', '/returns', body)).status).toBe(403);
    const { id } = (await (await seller('POST', '/returns', body)).json()) as { id: string };
    const read = await tech('GET', `/returns/${id}`);
    expect(read.status).toBe(200);
    const { items } = (await read.json()) as { items: { id: string }[] };
    const decision = { items: [{ id: items[0].id, itemCondition: 'ok', restockDecision: 'RESTOCK' }] };
    expect((await seller('POST', `/returns/${id}/accept`, decision)).status).toBe(403);
    expect((await accountant('POST', `/returns/${id}/accept`, decision)).status).toBe(403);
    expect((await tech('POST', `/returns/${id}/accept`, decision)).status).toBe(200);
    const [refund] = await pending(id);
    expect((await seller('POST', `/refunds/${refund.id}/execute`, { method: 'CASH' })).status).toBe(403);
    expect((await tech('GET', '/refunds')).status).toBe(403);
    expect((await accountant('POST', `/refunds/${refund.id}/execute`, { method: 'CASH' })).status).toBe(200);
  });
});
