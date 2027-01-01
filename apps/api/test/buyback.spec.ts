import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID as key } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PERMISSIONS } from '@phoneshop/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { BuybackService } from '../src/buyback/buyback.service';
import { DisbursementsService } from '../src/finance/disbursements.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { SalesService } from '../src/sales/sales.service';
import { PurchasesService } from '../src/purchasing/purchases.service';
import { SuppliersService } from '../src/purchasing/suppliers.service';
import { seed } from '../src/seed-data';
import { StockService } from '../src/stock/stock.service';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let app: INestApplication, prisma: PrismaService, buyback: BuybackService, money: DisbursementsService,
  sales: SalesService, stock: StockService, admin: string;
const all = new Set<string>(PERMISSIONS);
beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.init();
  prisma = app.get(PrismaService); buyback = app.get(BuybackService); money = app.get(DisbursementsService);
  sales = app.get(SalesService); stock = app.get(StockService);
  await seed(prisma);
  await prisma.systemSetting.deleteMany({ where: { key: 'tax.ratePercent' } });
  admin = (await prisma.user.create({ data: { fullName: 'B', phoneNormalized: `+9677${randomInt(1e7, 1e8)}`, passwordHash: 'x' } })).id;
});
afterAll(() => app.close());

const newImei = () => String(randomInt(1e13, 1e14));
const ok = (r: PromiseSettledResult<unknown>[]) => r.filter((x) => x.status === 'fulfilled').length;
const unitOf = (imei: string) => prisma.productUnit.findFirst({ where: { imei } });

async function variant(condition: 'NEW' | 'USED' = 'USED') {
  const category = await prisma.category.create({ data: { name: key() } });
  const brand = await prisma.brand.create({ data: { name: key() } });
  const product = await prisma.product.create({ data: { name: 'P', productType: 'PHONE', categoryId: category.id, brandId: brand.id } });
  return (await prisma.productVariant.create({ data: { productId: product.id, sku: key(), condition, salePrice: '1000', currencyCode: 'YER' } })).id;
}
async function opened() {
  const c = await prisma.customer.create({ data: { fullName: 'C', phoneNormalized: `+9677${randomInt(1e7, 1e8)}` } });
  return (await buyback.open(admin, key(), { customerId: c.id, deviceDescription: 'phone', sellerIdType: 'NATIONAL_ID',
    sellerIdNumber: '123', ownershipDeclared: true })).id;
}
const inspect = async (id: string, imei: string, ownershipCheck: 'PASSED' | 'FAILED' = 'PASSED') =>
  buyback.inspect(admin, key(), id, { variantId: await variant(), imei, condition: 'good', ownershipCheck });
const offer = (id: string, amount = '500') => buyback.offer(admin, key(), id,
  { amount, currencyCode: 'YER', validUntil: new Date(Date.now() + 86_400_000).toISOString() });
const accept = (id: string, offerId: string) => buyback.respond(admin, key(), id, offerId, { accept: true, approvalChannel: 'IN_STORE' });
async function accepted(imei = newImei()) {
  const id = await opened();
  await inspect(id, imei);
  await accept(id, (await offer(id)).id);
  return id;
}
const complete = (id: string, k = key()) => buyback.complete(admin, k, id);
const reverse = (id: string) => buyback.reverse(admin, key(), id, 'mistake');
const pay = (documentId: string, amount: string) => money.record(admin, key(),
  { method: 'CASH', currencyCode: 'YER', amount, purpose: 'BUYBACK', allocations: [{ documentId, amount }] });
/** The shop sells a new device with a 30-day warranty. */
async function soldDevice() {
  const imei = newImei(), variantId = await variant('NEW');
  const { productUnitId } = await stock.opening(admin, key(), { variantId, imei, reason: 'test', unitCost: '600', currencyCode: 'YER' });
  const { id: saleId } = await sales.create(admin, all, key(), { currencyCode: 'YER',
    items: [{ variantId, productUnitId: productUnitId!, quantity: 1, warrantyDays: 30 }],
    payments: [{ method: 'CASH', currencyCode: 'YER', amount: '1000' }] });
  return { imei, variantId, unitId: productUnitId!, saleId };
}
const saleItem = async (saleId: string) => (await sales.get(saleId, true)).items[0];

describe('buyback (SRS 9, 14.9)', () => {
  it('keeps the device out of stock until completion', async () => {
    const imei = newImei(), id = await opened();
    await inspect(id, imei);
    const o = await offer(id);
    await expect(complete(id)).rejects.toMatchObject({ code: 'BUYBACK_STATE' });
    await accept(id, o.id);
    expect(await unitOf(imei)).toBeNull();
    const { productUnitId } = await complete(id);
    expect((await unitOf(imei))!).toMatchObject({ id: productUnitId, status: 'AVAILABLE' });
    const cycle = await prisma.productUnitAcquisition.findFirstOrThrow({ where: { productUnitId, endedAt: null } });
    expect([cycle.costSource, cycle.unitCostYER.toFixed()]).toEqual(['BUYBACK', '500']);
  });

  it('blocks an offer without a passed ownership check, and a new inspection voids the approval', async () => {
    const id = await opened();
    await inspect(id, newImei(), 'FAILED');
    await expect(offer(id)).rejects.toMatchObject({ code: 'BUYBACK_OWNERSHIP' });
    const approved = await accepted();
    await inspect(approved, newImei());
    await expect(complete(approved)).rejects.toMatchObject({ code: 'BUYBACK_STATE' });
  });

  it('completes once under repeats, and once per IMEI under concurrency', async () => {
    const id = await accepted(), k = key();
    expect(await complete(id, k)).toEqual(await complete(id, k));
    const imei = newImei(), a = await accepted(imei), b = await accepted(imei);
    expect(ok(await Promise.allSettled([complete(a), complete(b)]))).toBe(1);
  });

  it('reuses the unit record, releases the sale line and ends the warranty; reversal restores all three', async () => {
    const d = await soldDevice();
    const id = await accepted(d.imei);
    expect((await buyback.get(id)).activeWarranties).toHaveLength(1);
    expect((await complete(id)).productUnitId).toBe(d.unitId);
    let line = await saleItem(d.saleId);
    expect(line.releasedAt).not.toBeNull();
    expect(line.warranty!.voidedAt).not.toBeNull();
    expect(await prisma.productUnitAcquisition.count({ where: { productUnitId: d.unitId } })).toBe(2);
    await reverse(id);
    line = await saleItem(d.saleId);
    expect([line.releasedAt, line.warranty!.voidedAt]).toEqual([null, null]);
    expect((await unitOf(d.imei))!).toMatchObject({ status: 'SOLD', variantId: d.variantId });
    // The original sale can still be cancelled: its own cost cycle reopens, not the reversed one.
    await sales.cancel(admin, key(), d.saleId, { reason: 'wrong device', goodsReturned: true });
    const open = await prisma.productUnitAcquisition.findFirstOrThrow({ where: { productUnitId: d.unitId, endedAt: null } });
    expect(open.costSource).toBe('OPENING');
  });

  it('never pays more than agreed, even concurrently, and must be unpaid to reverse', async () => {
    const id = await accepted();
    const t = await complete(id);
    const results = await Promise.allSettled([pay(t.id, '300'), pay(t.id, '300')]);
    expect(ok(results)).toBe(1);
    expect((await buyback.get(id)).transaction).toMatchObject({ paidAmount: '300', remainingAmount: '200' });
    await expect(reverse(id)).rejects.toMatchObject({ code: 'BUYBACK_PAID' });
    const paid = results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{ id: string }>;
    await money.reverse(admin, key(), paid.value.id, 'mistake');
    await reverse(id);
    await expect(pay(t.id, '100')).rejects.toMatchObject({ code: 'BUYBACK_STATE' });
    expect((await prisma.productUnit.findUniqueOrThrow({ where: { id: t.productUnitId } })).status).toBe('BUYBACK_REVERSED');
  });

  it('refuses to reverse a device that was sold, even if the sale was cancelled', async () => {
    const id = await accepted();
    const t = await complete(id);
    const unit = await prisma.productUnit.findUniqueOrThrow({ where: { id: t.productUnitId } });
    const { id: saleId } = await sales.create(admin, all, key(), { currencyCode: 'YER',
      items: [{ variantId: unit.variantId, productUnitId: unit.id, quantity: 1, warrantyDays: 0 }],
      payments: [{ method: 'CASH', currencyCode: 'YER', amount: '1000' }] });
    await expect(reverse(id)).rejects.toMatchObject({ code: 'BUYBACK_CONSUMED' });
    await sales.cancel(admin, key(), saleId, { reason: 'changed mind', goodsReturned: true });
    await expect(reverse(id)).rejects.toMatchObject({ code: 'BUYBACK_CONSUMED' });
  });

  it('a supplier receipt of a sold device ends its warranty; reversing the receipt restores it', async () => {
    const d = await soldDevice();
    const purchases = app.get(PurchasesService);
    const { id: supplierId } = await app.get(SuppliersService).create(admin, key(), { name: `S ${key()}` });
    const { id } = await purchases.create(admin, key(), { supplierId, currencyCode: 'YER',
      items: [{ variantId: d.variantId, quantity: 1, unitCost: '400' }] });
    await purchases.order(admin, key(), id);
    const itemId = (await purchases.get(id)).items[0].id;
    const { receiptId } = await purchases.receive(admin, key(), id, [{ purchaseItemId: itemId, units: [{ imei: d.imei }] }]);
    expect((await saleItem(d.saleId)).warranty!.voidedAt).not.toBeNull();
    await purchases.reverse(admin, key(), receiptId, 'wrong entry');
    const line = await saleItem(d.saleId);
    expect([line.releasedAt, line.warranty!.voidedAt]).toEqual([null, null]);
  });
});
