import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID as key } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { NewSale, SalesService } from '../src/sales/sales.service';
import { StockService } from '../src/stock/stock.service';
import { seed } from '../src/seed-data';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let app: INestApplication, prisma: PrismaService, sales: SalesService, stock: StockService, admin: string;
const all = new Set(['payments.record_cash', 'discounts.grant']);
beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.init();
  prisma = app.get(PrismaService); sales = app.get(SalesService); stock = app.get(StockService);
  await seed(prisma);
  await prisma.systemSetting.deleteMany({ where: { key: 'tax.ratePercent' } }); // other files leave a rate behind
  admin = (await prisma.user.create({ data: { fullName: 'S', phoneNormalized: `+9677${randomInt(1e7, 1e8)}`, passwordHash: 'x' } })).id;
});
afterAll(() => app.close());

async function goods(type: 'PHONE' | 'ACCESSORY', quantity = 1) {
  const category = await prisma.category.create({ data: { name: key() } });
  const brand = await prisma.brand.create({ data: { name: key() } });
  const product = await prisma.product.create({ data: { name: 'P', productType: type, categoryId: category.id, brandId: brand.id } });
  const variant = await prisma.productVariant.create({ data: { productId: product.id, sku: key(), salePrice: '1000', currencyCode: 'YER' } });
  const { productUnitId } = await stock.opening(admin, key(), { variantId: variant.id, reason: 'test', unitCost: '600', currencyCode: 'YER',
    ...(type === 'PHONE' ? { imei: String(randomInt(1e13, 1e14)) } : { quantity }) });
  return { variantId: variant.id, productUnitId: productUnitId ?? undefined };
}
const cash = (amount: string) => [{ method: 'CASH' as const, currencyCode: 'YER' as const, amount }];
const order = (item: { variantId: string; productUnitId?: string }, extra: Partial<NewSale> = {}): NewSale =>
  ({ currencyCode: 'YER', items: [{ ...item, quantity: 1, warrantyDays: 30 }], payments: cash('1000'), ...extra });
const sell = (input: NewSale, k = key(), permissions = all) => sales.create(admin, permissions, k, input);
const ok = (r: PromiseSettledResult<unknown>[]) => r.filter((x) => x.status === 'fulfilled').length;
const status = async (id: string) => (await prisma.productUnit.findUniqueOrThrow({ where: { id } })).status;

describe('in-store sales (SRS 6, 11.1, 14.3)', () => {
  it('sells one device once under concurrent requests', async () => {
    const phone = await goods('PHONE');
    expect(ok(await Promise.allSettled([sell(order(phone)), sell(order(phone))]))).toBe(1);
    expect(await prisma.saleItem.count({ where: { productUnitId: phone.productUnitId, releasedAt: null } })).toBe(1);
  });

  it('never oversells the last piece', async () => {
    const item = await goods('ACCESSORY', 1);
    expect(ok(await Promise.allSettled([sell(order(item)), sell(order(item))]))).toBe(1);
  });

  it('runs a repeated request once', async () => {
    const input = order(await goods('ACCESSORY', 5)), k = key();
    expect(await sell(input, k)).toEqual(await sell(input, k));
    expect((await prisma.inventory.findFirstOrThrow({ where: { variantId: input.items[0].variantId } })).quantity.toFixed()).toBe('4');
  });

  it('rolls everything back when an anonymous buyer underpays', async () => {
    const phone = await goods('PHONE');
    await expect(sell(order(phone, { payments: cash('999') }))).rejects.toMatchObject({ code: 'SALE_PAYMENT_REQUIRED' });
    expect(await status(phone.productUnitId!)).toBe('AVAILABLE');
  });

  it('quotes without changing stock', async () => {
    const phone = await goods('PHONE');
    expect(await sales.quote(admin, all, order(phone))).toEqual({ totalAmount: '1000' });
    expect(await status(phone.productUnitId!)).toBe('AVAILABLE');
  });

  it('needs the discount permission', async () => {
    const input = order(await goods('PHONE'), { orderDiscount: '100', payments: cash('900') });
    await expect(sell(input, key(), new Set(['payments.record_cash']))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await sell(input);
  });

  it('cancels: device returns, cycle reopens, warranty is voided, device can be sold again', async () => {
    const phone = await goods('PHONE');
    const { id } = await sell(order(phone));
    const before = await sales.get(id, true);
    const w = before.items[0].warranty!;
    expect(w.endsAt.getTime() - w.startsAt.getTime()).toBe(30 * 86_400_000);
    await sales.cancel(admin, key(), id, { reason: 'wrong device', goodsReturned: true });
    expect(await status(phone.productUnitId!)).toBe('AVAILABLE');
    expect((await sales.get(id, false)).items[0].warranty!.voidedAt).not.toBeNull();
    expect(await prisma.invoice.count({ where: { saleId: id, status: 'ISSUED' } })).toBe(0);
    await sell(order(phone));
  });
});
