import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { normalizeCode, parsePrice } from '@phoneshop/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { hashPassword } from '../src/auth/auth.service';
import { ProductsService } from '../src/catalog/products.service';
import { ShopServicesService } from '../src/catalog/shop-services.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { seed } from '../src/seed-data';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let app: INestApplication, url: string, prisma: PrismaService, products: ProductsService, services: ShopServicesService;
let admin: string, categoryId: string;
const PASS = 'Passw0rd!';
const unique = () => randomUUID().slice(0, 8).toUpperCase();
const imei = () => `35${randomInt(1_000_000, 9_999_999)}${randomInt(100_000, 999_999)}`;

async function makeUser(role: string) {
  const phone = `+9677${randomInt(10_000_000, 99_999_999)}`;
  const { id: roleId } = await prisma.role.findUniqueOrThrow({ where: { code: role } });
  const user = await prisma.user.create({ data: { fullName: role, phoneNormalized: phone,
    passwordHash: await hashPassword(PASS), roles: { create: { roleId } } } });
  return { id: user.id, phone };
}
async function signIn(role: string) {
  const { phone } = await makeUser(role);
  const res = await fetch(`${url}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone, password: PASS, clientType: 'MOBILE' }) });
  const token = (await res.json()).accessToken as string;
  return (method: string, path: string, body?: object) => fetch(url + path, { method, body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() } });
}

const product = (productType: 'PHONE' | 'ACCESSORY' = 'PHONE') =>
  products.create(admin, randomUUID(), { name: `P ${unique()}`, productType, categoryId });
const variant = async (productType?: 'PHONE' | 'ACCESSORY', price = '100') =>
  products.addVariant(admin, randomUUID(), (await product(productType)).id, { sku: `S-${unique()}`, price, currencyCode: 'USD' });
const history = (variantId: string) => products.priceHistory(variantId, 1);
const unit = (variantId: string, branchId: string, value: string | null) =>
  prisma.productUnit.create({ data: { variantId, branchId, imei: value, status: 'AVAILABLE' } });

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  url = (await app.getUrl()).replace('[::1]', 'localhost');
  prisma = app.get(PrismaService); products = app.get(ProductsService); services = app.get(ShopServicesService);
  await seed(prisma);
  admin = (await makeUser('ADMIN')).id;
  categoryId = (await products.createCategory(admin, randomUUID(), { name: `C ${unique()}` })).id;
});
afterAll(() => app.close());

describe('prices and codes (SRS 4.1)', () => {
  it('rejects instead of rounding, and accepts Arabic digits', () => {
    expect(parsePrice('١٢٫٥٠', 'USD')).toBe('12.5');
    expect(parsePrice('5000', 'YER')).toBe('5000');
    for (const bad of ['10.005', '0', '-1', '1e3', '1,000', '']) expect(parsePrice(bad, 'USD')).toBeNull();
    expect(parsePrice('10.5', 'YER')).toBeNull();
    expect(normalizeCode(' ip15-١٢٨ ')).toBe('IP15-128');
    expect(normalizeCode('a b')).toBeNull();
  });
});

describe('uniqueness (SRS 14.2)', () => {
  it('keeps SKU unique regardless of letter case, even when two requests race', async () => {
    const { id } = await product();
    const sku = `RACE-${unique()}`;
    const add = (code: string) => products.addVariant(admin, randomUUID(), id, { sku: code, price: '1', currencyCode: 'USD' });
    const r = await Promise.allSettled([add(sku), add(sku.toLowerCase())]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(r.find((x) => x.status === 'rejected')).toMatchObject({ reason: { code: 'SKU_TAKEN' } });
    expect(await prisma.productVariant.count({ where: { sku } })).toBe(1);
  });

  it('keeps IMEI unique when present, allows many units without one, and only for phones', async () => {
    const phone = await variant(), accessory = await variant('ACCESSORY');
    const branch = await prisma.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
    const value = imei();
    await unit(phone.id, branch.id, value);
    await expect(unit(phone.id, branch.id, value)).rejects.toMatchObject({ code: 'P2002' });
    await unit(phone.id, branch.id, null);
    await unit(phone.id, branch.id, null);
    await expect(unit(phone.id, branch.id, '')).rejects.toThrow();
    await expect(unit(accessory.id, branch.id, imei())).rejects.toThrow(/SERIALIZED/);
  });

  it('derives the stock type and freezes the product type', async () => {
    const phone = await variant(), accessory = await variant('ACCESSORY');
    const rows = await prisma.productVariant.findMany({ where: { id: { in: [phone.id, accessory.id] } } });
    expect(Object.fromEntries(rows.map((r) => [r.id, r.stockType]))).toEqual({ [phone.id]: 'SERIALIZED', [accessory.id]: 'QUANTITY' });
    const { productId } = rows[0];
    await expect(prisma.product.update({ where: { id: productId }, data: { productType: 'SPARE_PART' } })).rejects.toThrow();
  });

  it('rejects a category name that differs only in hamza', async () => {
    const tag = unique();
    await products.createCategory(admin, randomUUID(), { name: `أجهزة ${tag}` });
    await expect(products.createCategory(admin, randomUUID(), { name: `اجهزة ${tag}` })).rejects.toMatchObject({ code: 'NAME_TAKEN' });
  });
});

describe('price history (SRS 5.4)', () => {
  it('records the first price and each real change, with the employee', async () => {
    const { id } = await variant();
    await products.setPrice(admin, randomUUID(), id, { price: '100.00', currencyCode: 'USD' }); // unchanged
    await products.setPrice(admin, randomUUID(), id, { price: '60000', currencyCode: 'YER' });
    const rows = await history(id);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ oldPrice: null, oldCurrencyCode: null, newPrice: '100', newCurrencyCode: 'USD' });
    expect(rows[0]).toMatchObject({ oldPrice: '100', oldCurrencyCode: 'USD', newPrice: '60000', newCurrencyCode: 'YER', changedBy: 'ADMIN' });
    expect(await prisma.auditLog.count({ where: { entityId: id, action: 'VARIANT_PRICE' } })).toBe(1);
  });

  it('keeps an unbroken chain under concurrent changes', async () => {
    const { id } = await variant();
    await Promise.all(['110', '120', '130'].map((price) => products.setPrice(admin, randomUUID(), id, { price, currencyCode: 'USD' })));
    const rows = (await history(id)).reverse();
    expect(rows).toHaveLength(4);
    for (let i = 1; i < rows.length; i++) expect(rows[i].oldPrice).toBe(rows[i - 1].newPrice);
    expect((await prisma.productVariant.findUniqueOrThrow({ where: { id } })).salePrice.toFixed()).toBe(rows[3].newPrice);
  });

  it('applies a resent request once', async () => {
    const { id } = await variant();
    const key = randomUUID();
    const send = (price: string) => products.setPrice(admin, key, id, { price, currencyCode: 'USD' });
    await Promise.all([send('105'), send('105')]);
    expect(await history(id)).toHaveLength(2);
    await expect(send('106')).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('cannot be edited or deleted', async () => {
    const { id } = await variant();
    const [row] = await history(id);
    await expect(prisma.productPriceHistory.update({ where: { id: row.id }, data: { newPrice: '1' } })).rejects.toThrow(/append-only/);
    await expect(prisma.productPriceHistory.delete({ where: { id: row.id } })).rejects.toThrow(/append-only/);
  });

  it('works the same for services, whose code is unique', async () => {
    const input = { code: `SV-${unique()}`, nameAr: 'تغيير شاشة', nameEn: 'Screen', serviceType: 'REPAIR' as const,
      price: '5000', currencyCode: 'YER' as const };
    const { id } = await services.create(admin, randomUUID(), input);
    await expect(services.create(admin, randomUUID(), input)).rejects.toMatchObject({ code: 'SERVICE_CODE_TAKEN' });
    await services.setPrice(admin, randomUUID(), id, { price: '6000', currencyCode: 'YER' });
    const rows = await services.priceHistory(id, 1);
    expect(rows.map((r) => [r.oldPrice, r.newPrice])).toEqual([['5000', '6000'], [null, '5000']]);
    const [row] = rows;
    await expect(prisma.servicePriceHistory.delete({ where: { id: row.id } })).rejects.toThrow(/append-only/);
  });
});

describe('access (SRS 3.4)', () => {
  it('lets staff read the catalog and only the admin change it or read price history', async () => {
    const { id } = await variant();
    const { productId } = await prisma.productVariant.findUniqueOrThrow({ where: { id } });
    const price = { price: '1', currencyCode: 'USD' };
    for (const role of ['ACCOUNTANT', 'SALES', 'TECHNICIAN', 'SALES_TECHNICIAN']) {
      const call = await signIn(role);
      for (const path of ['/products', `/products/${productId}`, '/services', '/categories', '/brands'])
        expect((await call('GET', path)).status).toBe(200);
      expect((await call('PUT', `/variants/${id}/price`, price)).status).toBe(403);
      expect((await call('POST', '/products', {})).status).toBe(403);
      expect((await call('POST', '/services', {})).status).toBe(403);
      expect((await call('GET', `/variants/${id}/price-history`)).status).toBe(403);
    }
    expect((await fetch(`${url}/products`)).status).toBe(401);
    const boss = await signIn('ADMIN');
    expect((await boss('PUT', `/variants/${id}/price`, price)).status).toBe(200);
    expect((await boss('PATCH', `/variants/${id}`, { sku: 'X' })).status).toBe(400);
    expect((await boss('PATCH', `/products/${productId}`, { productType: 'ACCESSORY' })).status).toBe(400);
  });
});
