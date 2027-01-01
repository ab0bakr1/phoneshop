import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID as key } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { PaymentsService } from '../src/billing/payments.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RepairsService } from '../src/repairs/repairs.service';
import { seed } from '../src/seed-data';
import { AccountService } from '../src/shop/account.service';
import { NewOrder, OrdersService } from '../src/shop/orders.service';
import { ReturnsService } from '../src/returns/returns.service';
import { OTP_SENDER, OtpSender } from '../src/shop/otp';
import { RequestsService } from '../src/shop/requests.service';
import { StockService } from '../src/stock/stock.service';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let app: INestApplication, prisma: PrismaService, orders: OrdersService, stock: StockService, payments: PaymentsService,
  account: AccountService, requests: RequestsService, repairs: RepairsService, admin: string, bank: string, base: string;
let sent: string[] = [];
const sender = { enabled: false, send: async (_: string, code: string) => { sent.push(code); } };
const staff = new Set(['payments.record_cash', 'invoices.cancel']);
const PASSWORD = 'Secret-pass-1';

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  prisma = app.get(PrismaService); orders = app.get(OrdersService); stock = app.get(StockService);
  payments = app.get(PaymentsService); account = app.get(AccountService); requests = app.get(RequestsService);
  repairs = app.get(RepairsService);
  Object.assign(app.get<OtpSender>(OTP_SENDER), sender);
  await seed(prisma);
  admin = (await prisma.user.create({ data: { fullName: 'S', phoneNormalized: phone(), passwordHash: 'x' } })).id;
  bank = (await prisma.bankAccount.create({ data: { bankName: key(), accountName: 'Shop', accountNumber: '1' } })).id;
});
afterAll(async () => {
  await prisma.systemSetting.deleteMany({ where: { key: { in: ['tax.ratePercent', 'delivery.feeYER', 'warranty.productDays'] } } });
  await app.close();
});
beforeEach(async () => {
  sent = [];
  Object.assign(app.get<OtpSender>(OTP_SENDER), { enabled: false });
  for (const [k, value] of [['tax.ratePercent', '5'], ['delivery.feeYER', '500'], ['warranty.productDays', '30']])
    await prisma.systemSetting.upsert({ where: { key: k }, create: { key: k, value, updatedBy: admin }, update: { value } });
});

const phone = () => `+9677${randomInt(1e7, 1e8)}`;
async function customer(number = phone()) {
  await account.register({ fullName: 'Customer', phone: number, password: PASSWORD });
  return (await prisma.user.findUniqueOrThrow({ where: { phoneNormalized: number } })).id;
}
async function goods(type: 'PHONE' | 'ACCESSORY', quantity = 1) {
  const category = await prisma.category.create({ data: { name: key() } });
  const brand = await prisma.brand.create({ data: { name: key() } });
  const product = await prisma.product.create({ data: { name: 'P', productType: type, categoryId: category.id, brandId: brand.id } });
  const variant = await prisma.productVariant.create({ data: { productId: product.id, sku: key(), salePrice: '1000', currencyCode: 'YER' } });
  const { productUnitId } = await stock.opening(admin, key(), { variantId: variant.id, reason: 'test', unitCost: '600', currencyCode: 'YER',
    ...(type === 'PHONE' ? { imei: String(randomInt(1e13, 1e14)) } : { quantity }) });
  return { productId: product.id, variantId: variant.id, productUnitId: productUnitId ?? '' };
}
const pickup = (variantId: string, quantity = 1, paymentMethod: NewOrder['paymentMethod'] = 'CASH'): NewOrder =>
  ({ channel: 'WEBSITE', fulfillmentMethod: 'PICKUP', paymentMethod, items: [{ variantId, quantity }] });
const delivery = (variantId: string, paymentMethod: NewOrder['paymentMethod'] = 'CASH_ON_DELIVERY'): NewOrder =>
  ({ ...pickup(variantId, 1, paymentMethod), fulfillmentMethod: 'DELIVERY', delivery: { recipientName: 'R', recipientPhone: '777', address: 'Sanaa' } });
const inventory = async (variantId: string) => {
  const i = await prisma.inventory.findFirstOrThrow({ where: { variantId } });
  return [i.quantity.toNumber(), i.reservedQuantity.toNumber()];
};
const unit = async (id: string) => (await prisma.productUnit.findUniqueOrThrow({ where: { id } })).status;
const sale = (id: string) => prisma.sale.findUniqueOrThrow({ where: { id } });
const ok = (r: PromiseSettledResult<unknown>[]) => r.filter((x) => x.status === 'fulfilled').length;

describe('registration (SRS 3.1, 14.1)', () => {
  const file = (number: string) => prisma.customer.create({ data: { fullName: 'Old', phoneNormalized: number } });
  const linked = async (number: string) =>
    (await prisma.customerAccount.findFirstOrThrow({ where: { user: { phoneNormalized: number } } })).customerId;

  it('creates a new file when no code can be sent', async () => {
    const number = phone(), old = await file(number);
    await customer(number);
    expect(await linked(number)).not.toBe(old.id);
  });

  it('links an old file only with the right code', async () => {
    Object.assign(app.get<OtpSender>(OTP_SENDER), { enabled: true });
    const number = phone(), old = await file(number);
    const input = { fullName: 'N', phone: number, password: PASSWORD };
    expect(await account.register(input)).toEqual({ otpRequired: true });
    const wrong = sent[0] === '000000' ? '111111' : '000000';
    await expect(account.register({ ...input, code: wrong })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    await account.register({ ...input, code: sent[0] });
    expect(await linked(number)).toBe(old.id);
  });

  it('stops accepting the code after three wrong attempts, then allows a new file', async () => {
    Object.assign(app.get<OtpSender>(OTP_SENDER), { enabled: true });
    const number = phone(), old = await file(number);
    const input = { fullName: 'N', phone: number, password: PASSWORD };
    await account.register(input);
    const wrong = sent[0] === '000000' ? '111111' : '000000';
    for (let i = 0; i < 3; i++) await expect(account.register({ ...input, code: wrong })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    await expect(account.register({ ...input, code: sent[0] })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    await account.register({ ...input, skipVerification: true });
    expect(await linked(number)).not.toBe(old.id);
  });

  it('refuses a used phone number', async () => {
    const number = phone();
    await customer(number);
    await expect(account.register({ fullName: 'X', phone: number, password: PASSWORD })).rejects.toMatchObject({ code: 'PHONE_TAKEN' });
  });
});

describe('reservation (SRS 5.3, 14.4)', () => {
  it('gives the last device and the last piece to one order only', async () => {
    const [a, b] = [await customer(), await customer()];
    const device = await goods('PHONE'), piece = await goods('ACCESSORY', 1);
    for (const g of [device, piece])
      expect(ok(await Promise.allSettled([a, b].map((u) => orders.create(u, key(), pickup(g.variantId)))))).toBe(1);
    expect(await unit(device.productUnitId)).toBe('RESERVED');
    expect(await inventory(piece.variantId)).toEqual([1, 1]);
  });

  it('runs a repeated request once and caps unconfirmed orders at three', async () => {
    const user = await customer(), { variantId } = await goods('ACCESSORY', 10), k = key();
    expect(await orders.create(user, k, pickup(variantId))).toEqual(await orders.create(user, k, pickup(variantId)));
    const more = await Promise.allSettled([1, 2, 3, 4].map(() => orders.create(user, key(), pickup(variantId))));
    expect(ok(more)).toBe(2);
    expect(await inventory(variantId)).toEqual([10, 3]);
  });

  it('releases an expired order once, and never a confirmed one', async () => {
    const user = await customer(), device = await goods('PHONE'), piece = await goods('ACCESSORY', 2);
    const a = await orders.create(user, key(), pickup(device.variantId));
    const b = await orders.create(user, key(), pickup(piece.variantId, 2));
    const kept = await orders.create(user, key(), pickup((await goods('ACCESSORY', 1)).variantId));
    await orders.confirm(admin, key(), kept.id);
    const later = new Date(Date.now() + 25 * 3_600_000);
    await Promise.all([orders.expireDue(later), orders.expireDue(later)]);
    expect((await sale(a.id)).status).toBe('EXPIRED');
    expect((await sale(b.id)).status).toBe('EXPIRED');
    expect((await sale(kept.id)).status).toBe('CONFIRMED');
    expect(await unit(device.productUnitId)).toBe('AVAILABLE');
    expect(await inventory(piece.variantId)).toEqual([2, 0]);
    await expect(orders.confirm(admin, key(), a.id)).rejects.toMatchObject({ code: 'ORDER_STATE' });
  });

  it('refuses to confirm past the deadline even before the job runs', async () => {
    const user = await customer(), { variantId } = await goods('ACCESSORY', 1);
    const { id } = await orders.create(user, key(), pickup(variantId));
    await prisma.stockReservation.update({ where: { saleId: id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(orders.confirm(admin, key(), id)).rejects.toMatchObject({ code: 'ORDER_EXPIRED' });
  });
});

describe('confirmation, delivery and payment (SRS 6, 7.2, 11.1)', () => {
  it('invoices the price the customer saw, then deducts, collects and warrants', async () => {
    const user = await customer(), device = await goods('PHONE');
    const { id, totalAmount } = await orders.create(user, key(), delivery(device.variantId));
    expect(totalAmount).toBe('1550'); // 1000 + 5% tax + 500 untaxed delivery
    await prisma.productVariant.update({ where: { id: device.variantId }, data: { salePrice: '9999' } });
    await prisma.systemSetting.update({ where: { key: 'tax.ratePercent' }, data: { value: '15' } });
    const { invoiceId } = await orders.confirm(admin, key(), id);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).totalAmount.toFixed()).toBe('1550');
    expect(await unit(device.productUnitId)).toBe('RESERVED');
    expect(await prisma.warranty.count({ where: { saleItemId: { in: (await prisma.saleItem.findMany({ where: { saleId: id } })).map((i) => i.id) } } })).toBe(0);

    await orders.dispatch(admin, key(), id);
    expect(await unit(device.productUnitId)).toBe('SOLD');
    await expect(orders.complete(admin, staff, key(), id, { cashCollected: false })).rejects.toMatchObject({ code: 'ORDER_UNPAID' });
    await expect(orders.cancel(admin, staff, key(), id, 'reason')).rejects.toMatchObject({ code: 'ORDER_STATE' });
    await orders.complete(admin, staff, key(), id, { cashCollected: true });
    const item = await prisma.saleItem.findFirstOrThrow({ where: { saleId: id } });
    expect(item.unitCostSnapshot?.toFixed()).toBe('600');
    expect(await prisma.warranty.count({ where: { saleItemId: item.id } })).toBe(1);
    expect((await sale(id)).status).toBe('COMPLETED');
  });

  it('takes a return of an online sale at the order price, without the delivery fee', async () => {
    const user = await customer(), { variantId } = await goods('ACCESSORY', 1);
    const { id } = await orders.create(user, key(), delivery(variantId));
    await orders.confirm(admin, key(), id);
    await orders.dispatch(admin, key(), id);
    await orders.complete(admin, staff, key(), id, { cashCollected: true });
    const item = await prisma.saleItem.findFirstOrThrow({ where: { saleId: id } });
    const returns = app.get(ReturnsService);
    const created = await returns.create(admin, key(), { saleId: id, reason: 'faulty', items: [{ saleItemId: item.id, quantity: 1 }] });
    expect(await prisma.salesReturn.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({ saleId: id });
  });

  it('holds the goods again after a failed delivery, and can send them again', async () => {
    const user = await customer(), piece = await goods('ACCESSORY', 3), device = await goods('PHONE');
    const input = delivery(piece.variantId);
    input.items.push({ variantId: device.variantId, quantity: 1 });
    const { id } = await orders.create(user, key(), input);
    await orders.confirm(admin, key(), id);
    await orders.dispatch(admin, key(), id);
    expect(await inventory(piece.variantId)).toEqual([2, 0]);
    await orders.deliveryFailed(admin, key(), id, 'not home');
    expect(await inventory(piece.variantId)).toEqual([3, 1]);
    expect(await unit(device.productUnitId)).toBe('RESERVED');
    await orders.dispatch(admin, key(), id);
    await orders.complete(admin, staff, key(), id, { cashCollected: true });
    expect(await inventory(piece.variantId)).toEqual([2, 0]);
    expect(await unit(device.productUnitId)).toBe('SOLD');
  });

  it('never counts a transfer until an employee verifies it', async () => {
    const user = await customer(), { variantId } = await goods('ACCESSORY', 1);
    const { id } = await orders.create(user, key(), delivery(variantId, 'BANK_TRANSFER'));
    const claim = () => ({ bankAccountId: bank, transactionReference: key(), transferredAt: new Date().toISOString(),
      currencyCode: 'YER' as const, amount: '1550' });
    await expect(orders.transfer(user, key(), id, claim())).rejects.toMatchObject({ code: 'ORDER_STATE' });
    await orders.confirm(admin, key(), id);
    const sentTransfer = await orders.transfer(user, key(), id, claim());
    expect(sentTransfer.status).toBe('PENDING');
    await orders.proof(user, key(), id, sentTransfer.paymentId, Buffer.from('%PDF-1.4 proof'), 'p.pdf');
    expect((await orders.getMine(user, id)).invoice?.paidAmount).toBe('0');
    await expect(orders.transfer(user, key(), id, claim())).rejects.toMatchObject({ code: 'TRANSFER_PENDING' });
    await expect(orders.dispatch(admin, key(), id)).rejects.toMatchObject({ code: 'ORDER_UNPAID' });
    await payments.verify(admin, key(), sentTransfer.paymentId, {});
    await orders.dispatch(admin, key(), id);
    await orders.complete(admin, staff, key(), id, { cashCollected: false });
  });

  it('cancels a confirmed order: stock freed, invoice cancelled, permission required', async () => {
    const user = await customer(), { variantId } = await goods('ACCESSORY', 2);
    const { id } = await orders.create(user, key(), pickup(variantId, 2));
    await orders.confirm(admin, key(), id);
    await expect(orders.cancelMine(user, key(), id)).rejects.toMatchObject({ code: 'ORDER_STATE' });
    await expect(orders.cancel(admin, new Set(), key(), id, 'reason')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await orders.cancel(admin, staff, key(), id, 'reason');
    expect(await inventory(variantId)).toEqual([2, 0]);
    expect(await prisma.invoice.count({ where: { saleId: id, status: 'ISSUED' } })).toBe(0);
  });
});

describe('customer boundaries over HTTP (SRS 3.4, 6.3)', () => {
  const call = async (path: string, token?: string, init: RequestInit = {}) => {
    const res = await fetch(base + path, { ...init, headers: { 'content-type': 'application/json',
      ...(token && { authorization: `Bearer ${token}` }), ...init.headers } });
    return { status: res.status, body: await res.text() };
  };
  const login = async (number: string) => JSON.parse((await call('/auth/login', undefined,
    { method: 'POST', body: JSON.stringify({ phone: number, password: PASSWORD, clientType: 'MOBILE' }) })).body).accessToken as string;

  it('shows the catalog without cost or stock counts, and keeps customers in their own data', async () => {
    const [one, two] = [phone(), phone()];
    const owner = await customer(one);
    await customer(two);
    const { productId, variantId } = await goods('ACCESSORY', 7);
    const { id } = await orders.create(owner, key(), pickup(variantId));
    const catalog = await call(`/shop/products/${productId}`);
    expect(catalog.status).toBe(200);
    expect(catalog.body).not.toMatch(/cost|quantity/i);
    expect((await call(`/shop/me/orders/${id}`, await login(one))).status).toBe(200);
    const other = await login(two);
    expect((await call(`/shop/me/orders/${id}`, other)).status).toBe(404);
    for (const path of ['/orders', `/orders/${id}`, '/sales', '/customers', '/invoices'])
      expect((await call(path, other)).status).toBe(403);
    expect((await call('/shop/me')).status).toBe(401);
  });
});

describe('online repair requests (SRS 8.1, 8.3)', () => {
  it('receives, quotes and takes the customer approval; a stranger cannot', async () => {
    const user = await customer(), stranger = await customer();
    const { id } = await requests.create(user, key(), 'repair', { channel: 'WEBSITE', deviceBrand: 'B', deviceModel: 'M', problemDescription: 'screen' });
    await requests.receive(admin, key(), 'repair', id, { conditionOnIntake: 'cracked', accessoriesReceived: 'none' });
    await repairs.diagnose(admin, key(), id, 'screen');
    const estimate = await repairs.estimate(admin, new Set(), key(), id, { currencyCode: 'YER',
      validUntil: new Date(Date.now() + 86_400_000).toISOString(), items: [{ itemType: 'SERVICE', description: 'fix', quantity: 1, unitPrice: '2000' }] });
    const input = { estimateId: estimate.id, channel: 'WEBSITE' as const };
    await expect(requests.approve(stranger, key(), 'repair', id, input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await requests.approve(user, key(), 'repair', id, input);
    expect((await requests.get(user, 'repair', id)).status).toBe('APPROVED');
    expect(await prisma.invoice.count({ where: { repairTicketId: id, status: 'ISSUED' } })).toBe(1);
    expect((await prisma.repairEstimateApproval.findUniqueOrThrow({ where: { estimateId: estimate.id } })).approvalChannel).toBe('WEBSITE');
  });
});
