import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID as key } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/auth.service';
import { AppModule } from '../src/app.module';
import { ProductsService } from '../src/catalog/products.service';
import { ExchangeRatesService } from '../src/currencies/exchange-rates.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { PurchasesService } from '../src/purchasing/purchases.service';
import { SuppliersService } from '../src/purchasing/suppliers.service';
import { seed } from '../src/seed-data';
import { StockService } from '../src/stock/stock.service';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let url: string;
let app: INestApplication, prisma: PrismaService, products: ProductsService, stock: StockService,
  purchases: PurchasesService, suppliers: SuppliersService, rates: ExchangeRatesService,
  admin: string, categoryId: string, supplierId: string;
beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  url = (await app.getUrl()).replace('[::1]', 'localhost');
  prisma = app.get(PrismaService); products = app.get(ProductsService); stock = app.get(StockService);
  purchases = app.get(PurchasesService); suppliers = app.get(SuppliersService); rates = app.get(ExchangeRatesService);
  await seed(prisma);
  admin = (await prisma.user.create({ data: { fullName: 'A', phoneNormalized: `+9677${randomInt(1e7, 1e8)}`, passwordHash: 'x' } })).id;
  categoryId = (await products.createCategory(admin, key(), { name: `B ${key()}` })).id;
  supplierId = (await suppliers.create(admin, key(), { name: `Sup ${key()}` })).id;
});
afterAll(() => app.close());

async function variant(productType: 'PHONE' | 'ACCESSORY') {
  const p = await products.create(admin, key(), { name: `P ${key()}`, productType, categoryId });
  return (await products.addVariant(admin, key(), p.id, { sku: `B-${key().slice(0, 12)}`, price: '1000', currencyCode: 'YER' })).id;
}
async function order(variantId: string, quantity: number, unitCost = '100', currencyCode: 'YER' | 'USD' = 'YER') {
  const { id } = await purchases.create(admin, key(), { supplierId, currencyCode, items: [{ variantId, quantity, unitCost }] });
  await purchases.order(admin, key(), id);
  return { id, itemId: (await purchases.get(id)).items[0].id };
}
const imei = () => `35${randomInt(1e12, 2e12)}`;
const receiveQty = (o: { id: string; itemId: string }, quantity: number, k = key()) =>
  purchases.receive(admin, k, o.id, [{ purchaseItemId: o.itemId, quantity }]);
const receiveUnits = (o: { id: string; itemId: string }, ...numbers: string[]) =>
  purchases.receive(admin, key(), o.id, [{ purchaseItemId: o.itemId, units: numbers.map((n) => ({ imei: n })) }]);
const levels = (id: string) => stock.levels(id, true);
const ok = (r: PromiseSettledResult<unknown>[]) => r.filter((x) => x.status === 'fulfilled').length;
const writeOff = async (variantId: string, delta = -1, productUnitId?: string) => stock.approve(admin, key(),
  (await stock.request(admin, key(), { variantId, quantityDelta: delta, productUnitId, reason: 'damaged' })).id);

describe('purchasing (SRS 5.4, 10.1, 14.5)', () => {
  it('adds stock only on receipt, once per key, at the weighted average', async () => {
    const v = await variant('ACCESSORY'), a = await order(v, 10, '100'), k = key();
    expect((await levels(v)).quantity).toBe('0');
    await receiveQty(a, 4, k);
    await receiveQty(a, 4, k);
    const b = await order(v, 4, '200');
    await receiveQty(b, 4);
    expect(await levels(v)).toMatchObject({ quantity: '8', averageCostYER: '150' });
    expect(await purchases.get(a.id)).toMatchObject({ status: 'PARTIALLY_RECEIVED', receivedAmount: '400', totalAmount: '1000' });
    expect((await purchases.get(b.id)).status).toBe('RECEIVED');
  });

  it('never over-receives under concurrency', async () => {
    const v = await variant('ACCESSORY'), o = await order(v, 5);
    expect(ok(await Promise.allSettled([receiveQty(o, 4), receiveQty(o, 4)]))).toBe(1);
    expect((await levels(v)).quantity).toBe('4');
  });

  it('keeps the average right when two orders are received at the same time', async () => {
    const v = await variant('ACCESSORY'), a = await order(v, 3, '100'), b = await order(v, 1, '500');
    await Promise.all([receiveQty(a, 3), receiveQty(b, 1)]);
    expect(await levels(v)).toMatchObject({ quantity: '4', averageCostYER: '200' });
  });

  it('costs each receipt at its own rate and keeps the order estimate', async () => {
    const v = await variant('PHONE');
    await rates.approve(admin, key(), { fromCurrency: 'USD', rate: '500', confirmLargeChange: true });
    const o = await order(v, 2, '10.50', 'USD');
    await receiveUnits(o, imei());
    await rates.approve(admin, key(), { fromCurrency: 'USD', rate: '600', confirmLargeChange: true });
    await receiveUnits(o, imei());
    const cycles = await prisma.productUnitAcquisition.findMany({ where: { variantId: v }, orderBy: { acquiredAt: 'asc' } });
    expect(cycles.map((c) => c.unitCostYER.toFixed())).toEqual(['5250', '6300']);
    expect(await purchases.get(o.id)).toMatchObject({ exchangeRate: '500', totalAmountYER: '10500', receivedAmount: '21' });
  });

  it('rejects the whole receipt on a taken IMEI, and reuses the record of a sold device', async () => {
    const v = await variant('PHONE'), o = await order(v, 4), first = imei();
    await receiveUnits(o, first);
    await expect(receiveUnits(o, imei(), first)).rejects.toMatchObject({ code: 'IMEI_TAKEN' });
    expect((await levels(v)).units).toHaveLength(1);
    const { id } = (await levels(v)).units[0];
    // Selling arrives in unit 8: imitate its end state.
    await prisma.productUnit.update({ where: { id }, data: { status: 'SOLD' } });
    await prisma.productUnitAcquisition.updateMany({ where: { productUnitId: id }, data: { endedAt: new Date() } });
    const again = await receiveUnits(o, first);
    expect((await levels(v)).units).toMatchObject([{ id, status: 'AVAILABLE' }]);
    expect(await prisma.productUnitAcquisition.count({ where: { productUnitId: id } })).toBe(2);
    await purchases.reverse(admin, key(), again.receiptId, 'wrong entry');
    expect((await levels(v)).units).toMatchObject([{ id, status: 'SOLD' }]);
  });

  it('reverses a receipt once, restoring stock and average, and allows receiving again', async () => {
    const v = await variant('ACCESSORY');
    await receiveQty(await order(v, 2, '100'), 2);
    const wrong = await order(v, 2, '900');
    const { receiptId } = await receiveQty(wrong, 2);
    const results = await Promise.allSettled([1, 2].map(() => purchases.reverse(admin, key(), receiptId, 'wrong price')));
    expect(ok(results)).toBe(1);
    expect(await levels(v)).toMatchObject({ quantity: '2', averageCostYER: '100' });
    expect(await purchases.get(wrong.id)).toMatchObject({ status: 'ORDERED', receivedAmount: '0' });

    const phone = await variant('PHONE'), o = await order(phone, 1), n = imei();
    await purchases.reverse(admin, key(), (await receiveUnits(o, n)).receiptId, 'wrong entry');
    await receiveUnits(o, n);
    expect((await levels(phone)).units).toMatchObject([{ status: 'AVAILABLE' }]);
  });

  it('refuses a reversal after goods left stock', async () => {
    const v = await variant('ACCESSORY'), o = await order(v, 3);
    const { receiptId } = await receiveQty(o, 3);
    await writeOff(v);
    await expect(purchases.reverse(admin, key(), receiptId, 'too late')).rejects.toMatchObject({ code: 'RECEIPT_CONSUMED' });

    const phone = await variant('PHONE'), p = await order(phone, 1);
    const r = await receiveUnits(p, imei());
    const unit = (await levels(phone)).units[0].id;
    await writeOff(phone, -1, unit);
    await writeOff(phone, 1, unit); // restored, but it did leave
    await expect(purchases.reverse(admin, key(), r.receiptId, 'too late')).rejects.toMatchObject({ code: 'RECEIPT_CONSUMED' });
    expect((await purchases.get(p.id)).status).toBe('RECEIVED');
  });

  it('follows the state machine, and keeps receipts immutable', async () => {
    const v = await variant('ACCESSORY'), o = await order(v, 2);
    const input = { supplierId, currencyCode: 'YER' as const, items: [{ variantId: v, quantity: 1, unitCost: '1' }] };
    await expect(purchases.update(admin, key(), o.id, input)).rejects.toMatchObject({ code: 'PURCHASE_STATE' });
    await expect(purchases.close(admin, key(), o.id, 'nothing yet')).rejects.toMatchObject({ code: 'PURCHASE_STATE' });
    const { receiptId } = await receiveQty(o, 1);
    await expect(purchases.cancel(admin, key(), o.id, 'too late')).rejects.toMatchObject({ code: 'PURCHASE_STATE' });
    await purchases.close(admin, key(), o.id, 'supplier out');
    await expect(receiveQty(o, 1)).rejects.toMatchObject({ code: 'PURCHASE_STATE' });
    await expect(prisma.purchaseReceipt.delete({ where: { id: receiptId } })).rejects.toThrow();
    await expect(prisma.purchaseItem.updateMany({ where: { purchaseId: o.id }, data: { unitCost: '1' } })).rejects.toThrow();
  });

  it('records a supplier invoice number once', async () => {
    const v = await variant('ACCESSORY'), number = key();
    const input = { supplierId, currencyCode: 'YER' as const, supplierInvoiceNumber: number, items: [{ variantId: v, quantity: 1, unitCost: '1' }] };
    const { id } = await purchases.create(admin, key(), input);
    await expect(purchases.create(admin, key(), input)).rejects.toMatchObject({ code: 'SUPPLIER_INVOICE_TAKEN' });
    await purchases.cancel(admin, key(), id, 'entered twice');
    await expect(purchases.create(admin, key(), input)).resolves.toHaveProperty('id');
  });
});

async function signIn(role: string) {
  const phone = `+9677${randomInt(1e7, 1e8)}`;
  const { id: roleId } = await prisma.role.findUniqueOrThrow({ where: { code: role } });
  await prisma.user.create({ data: { fullName: role, phoneNormalized: phone, passwordHash: await hashPassword('Passw0rd!'),
    roles: { create: { roleId } } } });
  const res = await fetch(`${url}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone, password: 'Passw0rd!', clientType: 'MOBILE' }) });
  const token = (await res.json()).accessToken as string;
  return (method: string, path: string, body?: object) => fetch(url + path, { method, body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': key() } });
}

describe('purchasing permissions over HTTP (SRS 3.4)', () => {
  it('lets the accountant read, only the admin change, and others see nothing', async () => {
    const v = await variant('ACCESSORY'), o = await order(v, 1);
    const sales = await signIn('SALES'), accountant = await signIn('ACCOUNTANT'), boss = await signIn('ADMIN');
    for (const path of ['/suppliers', '/purchases', `/purchases/${o.id}`]) {
      expect((await sales('GET', path)).status).toBe(403);
      expect((await accountant('GET', path)).status).toBe(200);
    }
    const body = { lines: [{ purchaseItemId: o.itemId, quantity: 1 }] };
    expect((await accountant('POST', `/purchases/${o.id}/receipts`, body)).status).toBe(403);
    expect((await accountant('POST', '/suppliers', { name: key() })).status).toBe(403);
    expect((await boss('POST', `/purchases/${o.id}/receipts`, body)).status).toBe(201);
  });
});
