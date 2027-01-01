import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID as key } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/auth.service';
import { AppModule } from '../src/app.module';
import { ProductsService } from '../src/catalog/products.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { seed } from '../src/seed-data';
import { StockService } from '../src/stock/stock.service';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let url: string;
let app: INestApplication, prisma: PrismaService, products: ProductsService, stock: StockService, admin: string, categoryId: string;
beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  url = (await app.getUrl()).replace('[::1]', 'localhost');
  prisma = app.get(PrismaService); products = app.get(ProductsService); stock = app.get(StockService);
  await seed(prisma);
  admin = (await prisma.user.create({ data: { fullName: 'A', phoneNormalized: `+9677${randomInt(1e7, 1e8)}`, passwordHash: 'x' } })).id;
  categoryId = (await products.createCategory(admin, key(), { name: `S ${key()}` })).id;
});
afterAll(() => app.close());

async function variant(productType: 'PHONE' | 'ACCESSORY') {
  const p = await products.create(admin, key(), { name: `P ${key()}`, productType, categoryId });
  return (await products.addVariant(admin, key(), p.id, { sku: `K-${key().slice(0, 12)}`, price: '1000', currencyCode: 'YER' })).id;
}
const open = (variantId: string, more: object = {}, k = key()) =>
  stock.opening(admin, k, { variantId, unitCost: '100', currencyCode: 'YER', reason: 'opening', ...more });
const ask = async (variantId: string, quantityDelta: number, productUnitId?: string) =>
  (await stock.request(admin, key(), { variantId, quantityDelta, productUnitId, reason: 'count' })).id;
const ok = (r: PromiseSettledResult<unknown>[]) => r.filter((x) => x.status === 'fulfilled').length;
const quantity = async (id: string) => (await stock.levels(id, true)).quantity;

describe('stock (SRS 5.2, 5.4, 14.4, 14.5)', () => {
  it('runs a repeated opening once and keeps a weighted average', async () => {
    const v = await variant('ACCESSORY'), k = key();
    await open(v, { quantity: 2 }, k);
    await open(v, { quantity: 2 }, k);
    await open(v, { quantity: 2, unitCost: '200' });
    expect(await stock.levels(v, true)).toMatchObject({ quantity: '4', averageCostYER: '150' });
    expect(await stock.levels(v, false)).not.toHaveProperty('averageCostYER');
  });

  it('changes nothing before approval, and concurrent approvals never go negative', async () => {
    const v = await variant('ACCESSORY');
    await open(v, { quantity: 5 });
    const [a, b] = [await ask(v, -4), await ask(v, -4)];
    expect(await quantity(v)).toBe('5');
    expect(ok(await Promise.allSettled([stock.approve(admin, key(), a), stock.approve(admin, key(), b)]))).toBe(1);
    expect(await quantity(v)).toBe('1');
    expect(await prisma.stockAdjustment.count({ where: { variantId: v, status: 'PENDING' } })).toBe(1);
  });

  it('approves one request only once', async () => {
    const v = await variant('ACCESSORY');
    await open(v, { quantity: 5 });
    const a = await ask(v, -1);
    expect(ok(await Promise.allSettled([stock.approve(admin, key(), a), stock.approve(admin, key(), a)]))).toBe(1);
    expect(await quantity(v)).toBe('4');
  });

  it('does not touch reserved quantity, and needs a cost for a first surplus', async () => {
    const v = await variant('ACCESSORY');
    await expect(stock.approve(admin, key(), await ask(v, 1))).rejects.toMatchObject({ code: 'COST_REQUIRED' });
    await open(v, { quantity: 3 });
    await prisma.inventory.updateMany({ where: { variantId: v }, data: { reservedQuantity: 2 } });
    await expect(stock.approve(admin, key(), await ask(v, -2))).rejects.toMatchObject({ code: 'STOCK_UNAVAILABLE' });
  });

  it('writes a device off once, restores the same unit, and rejects a duplicate IMEI', async () => {
    const v = await variant('PHONE'), imei = `35${randomInt(1e12, 2e12)}`;
    const { productUnitId } = await open(v, { imei });
    await expect(open(v, { imei })).rejects.toMatchObject({ code: 'IMEI_TAKEN' });
    const [a, b] = [await ask(v, -1, productUnitId!), await ask(v, -1, productUnitId!)];
    expect(ok(await Promise.allSettled([stock.approve(admin, key(), a), stock.approve(admin, key(), b)]))).toBe(1);
    await stock.approve(admin, key(), await ask(v, 1, productUnitId!));
    expect((await stock.levels(v, true)).units).toMatchObject([{ id: productUnitId, status: 'AVAILABLE' }]);
  });

  it('keeps movements append-only', async () => {
    const v = await variant('ACCESSORY');
    await open(v, { quantity: 1 });
    await expect(prisma.stockMovement.deleteMany({ where: { variantId: v } })).rejects.toThrow();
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

describe('stock permissions over HTTP (SRS 3.4, 6.3)', () => {
  it('lets only ADMIN open and approve, and hides cost without cost.view', async () => {
    const v = await variant('ACCESSORY');
    await open(v, { quantity: 2 });
    const body = { variantId: v, quantityDelta: -1, reason: 'damaged' };
    const sales = await signIn('SALES'), accountant = await signIn('ACCOUNTANT'), boss = await signIn('ADMIN');
    expect((await sales('POST', '/stock/opening', {})).status).toBe(403);
    expect((await sales('GET', '/stock/adjustments')).status).toBe(403);
    expect((await accountant('POST', '/stock/adjustments', body)).status).toBe(403);
    const made = await sales('POST', '/stock/adjustments', body);
    expect(made.status).toBe(201);
    const { id } = await made.json();
    expect((await sales('POST', `/stock/adjustments/${id}/approve`)).status).toBe(403);
    expect((await sales('POST', `/stock/adjustments/${id}/reject`, { reason: 'none' })).status).toBe(403);
    expect(await (await sales('GET', `/stock/variants/${v}`)).json()).not.toHaveProperty('averageCostYER');
    expect(await (await accountant('GET', `/stock/variants/${v}`)).json()).toHaveProperty('averageCostYER', '100');
    expect((await boss('POST', `/stock/adjustments/${id}/approve`)).status).toBe(200);
    expect((await fetch(`${url}/stock/variants/${v}`)).status).toBe(401);
  });
});
