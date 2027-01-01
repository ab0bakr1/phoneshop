import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID as key } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { permissionsOf } from '@phoneshop/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { hashPassword } from '../src/auth/auth.service';
import { ProductsService } from '../src/catalog/products.service';
import { ExchangeRatesService } from '../src/currencies/exchange-rates.service';
import { AttachmentsService } from '../src/files/attachments.service';
import { deviceCostYER, DeviceCostsService } from '../src/finance/device-costs.service';
import { DisbursementsService, NewDisbursement } from '../src/finance/disbursements.service';
import { ExpensesService } from '../src/finance/expenses.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { PurchasesService } from '../src/purchasing/purchases.service';
import { seed } from '../src/seed-data';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';
process.env.FILES_DIR = mkdtempSync(join(tmpdir(), 'files-'));

let app: INestApplication, prisma: PrismaService, pay: DisbursementsService, expenses: ExpensesService, costs: DeviceCostsService,
  purchases: PurchasesService, files: AttachmentsService, url: string, admin: string, bank: string;
beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  url = (await app.getUrl()).replace('[::1]', 'localhost');
  prisma = app.get(PrismaService); pay = app.get(DisbursementsService); expenses = app.get(ExpensesService);
  costs = app.get(DeviceCostsService); purchases = app.get(PurchasesService); files = app.get(AttachmentsService);
  await seed(prisma);
  admin = (await prisma.user.create({ data: { fullName: 'A', phoneNormalized: `+9677${randomInt(1e7, 1e8)}`, passwordHash: 'x' } })).id;
  await app.get(ExchangeRatesService).approve(admin, key(), { fromCurrency: 'USD', rate: '537.5', confirmLargeChange: true });
  bank = (await prisma.bankAccount.create({ data: { bankName: 'B', accountName: 'Shop', accountNumber: key() } })).id;
});
afterAll(() => app.close());

async function variant(productType: 'PHONE' | 'SPARE_PART') {
  const category = await prisma.category.create({ data: { name: key() } });
  const product = await prisma.product.create({ data: { name: key(), productType, categoryId: category.id } });
  return (await prisma.productVariant.create({ data: { productId: product.id, sku: key(), salePrice: '10', currencyCode: 'USD' } })).id;
}
const supplier = async () => (await prisma.supplier.create({ data: { name: key() } })).id;
async function order(supplierId: string, variantId: string, quantity: number, unitCost: string, currencyCode: 'YER' | 'USD' = 'YER') {
  const { id } = await purchases.create(admin, key(), { supplierId, currencyCode, items: [{ variantId, quantity, unitCost }] });
  await purchases.order(admin, key(), id);
  return { id, item: (await prisma.purchaseItem.findFirstOrThrow({ where: { purchaseId: id } })).id };
}
const cash = (purpose: 'PURCHASE' | 'EXPENSE', documentId: string, amount: string, currencyCode: 'YER' | 'USD' = 'YER'): NewDisbursement =>
  ({ method: 'CASH', purpose, currencyCode, amount, allocations: [{ documentId, amount }] });
const expense = async (amount: string, category: 'DEVICE_PREP' | 'SALARIES' = 'DEVICE_PREP', currencyCode: 'YER' | 'USD' = 'YER') =>
  (await expenses.create(admin, key(), { category, description: 'test', amount, currencyCode, incurredAt: new Date().toISOString() })).id;
const balance = async (id: string) => { const p = await purchases.get(id); return [p.paidAmount, p.dueAmount, p.advanceAmount]; };
const credit = async (id: string) => (await pay.list(1)).find((d) => d.id === id)!.unallocatedAmount;
const ok = (r: PromiseSettledResult<unknown>[]) => r.filter((x) => x.status === 'fulfilled').length;
async function device() {
  const { id, item } = await order(await supplier(), await variant('PHONE'), 1, '100000');
  const { receiptId } = await purchases.receive(admin, key(), id, [{ purchaseItemId: item, units: [{ serialNumber: key() }] }]);
  const movement = await prisma.stockMovement.findFirstOrThrow({ where: { sourceId: receiptId } });
  return { unit: movement.productUnitId!, receiptId };
}
async function part(quantity: number) {
  const id = await variant('SPARE_PART');
  const { id: branchId } = await prisma.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
  await prisma.inventory.create({ data: { branchId, variantId: id, quantity, averageCostYER: '2500' } });
  return id;
}
const onHand = async (variantId: string) => (await prisma.inventory.findFirstOrThrow({ where: { variantId } })).quantity.toFixed();
const cycleCost = async (unit: string) =>
  (await deviceCostYER(prisma, (await prisma.productUnitAcquisition.findFirstOrThrow({ where: { productUnitId: unit } })).id)).toFixed();

describe('disbursements and supplier payments (SRS 7.5, 10.2, 12.2)', () => {
  it('pays once with one outgoing movement, and never over the order under concurrency', async () => {
    const po = await order(await supplier(), await variant('PHONE'), 2, '500');
    const k = key(), first = await pay.record(admin, k, cash('PURCHASE', po.id, '300'));
    expect(await pay.record(admin, k, cash('PURCHASE', po.id, '300'))).toEqual(first);
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => pay.record(admin, key(), cash('PURCHASE', po.id, '600'))));
    expect(ok(results)).toBe(1);
    expect(await balance(po.id)).toEqual(['900', '0', '900']);
    const moves = await prisma.moneyMovement.findMany({ where: { disbursementId: first.id } });
    expect(moves.map((m) => [m.direction, m.amountYER.toFixed()])).toEqual([['OUT', '300']]);
  });

  it('turns an advance into supplier credit on cancel, and allocates it only to that supplier', async () => {
    const s = await supplier(), v = await variant('PHONE');
    const a = await order(s, v, 1, '1000'), b = await order(s, v, 1, '1000'), other = await order(await supplier(), v, 1, '1000');
    const d = await pay.record(admin, key(), cash('PURCHASE', a.id, '700'));
    await purchases.cancel(admin, key(), a.id, 'supplier out of stock');
    expect(await credit(d.id)).toBe('700');
    const to = (documentId: string, amount: string) => pay.allocate(admin, key(), d.id, [{ documentId, amount }]);
    await expect(to(other.id, '700')).rejects.toThrow('SUPPLIER_MISMATCH');
    await expect(to(b.id, '701')).rejects.toThrow('OVER_ALLOCATION');
    await to(b.id, '700');
    expect(await credit(d.id)).toBe('0');
  });

  it('releases what exceeds the received value on close and on a later receipt reversal, across currencies', async () => {
    const po = await order(await supplier(), await variant('SPARE_PART'), 4, '10', 'USD');
    const { receiptId } = await purchases.receive(admin, key(), po.id, [{ purchaseItemId: po.item, quantity: 1 }]);
    const d = await pay.record(admin, key(), cash('PURCHASE', po.id, '21500')); // YER for 40 USD
    expect(await balance(po.id)).toEqual(['40', '0', '30']);
    await purchases.close(admin, key(), po.id, 'rest not coming');
    expect(await balance(po.id)).toEqual(['10', '0', '0']);
    expect(await credit(d.id)).toBe('16125');
    await purchases.reverse(admin, key(), receiptId, 'wrong goods');
    expect(await balance(po.id)).toEqual(['0', '0', '0']);
    expect(await credit(d.id)).toBe('21500');
  });

  it('reverses with an opposite movement, frees the reference, and cannot be edited', async () => {
    const e = await expense('400'), reference = key();
    const transfer: NewDisbursement = { ...cash('EXPENSE', e, '400'), method: 'BANK_TRANSFER',
      transfer: { bankAccountId: bank, transactionReference: reference, transferredAt: new Date().toISOString() } };
    const d = await pay.record(admin, key(), transfer);
    const second = { ...transfer, allocations: [{ documentId: await expense('400'), amount: '400' }] };
    await expect(pay.record(admin, key(), second)).rejects.toThrow('TRANSFER_REFERENCE_TAKEN');
    await expect(expenses.cancel(admin, key(), e, 'mistake')).rejects.toThrow('EXPENSE_IN_USE');
    await expect(prisma.disbursement.update({ where: { id: d.id }, data: { amount: '1' } })).rejects.toThrow();
    await pay.reverse(admin, key(), d.id, 'entered twice');
    await expect(pay.reverse(admin, key(), d.id, 'again')).rejects.toThrow('DISBURSEMENT_STATE');
    expect((await prisma.moneyMovement.findMany({ where: { disbursementId: d.id }, orderBy: { occurredAt: 'asc' } })).map((m) => m.direction)).toEqual(['OUT', 'IN']);
    await expect(pay.record(admin, key(), second)).resolves.toBeDefined();
    await expect(expenses.cancel(admin, key(), e, 'mistake')).resolves.toMatchObject({ status: 'CANCELLED' });
    await expect(pay.record(admin, key(), cash('EXPENSE', e, '1'))).rejects.toThrow('EXPENSE_STATE');
  });
});

describe('device preparation costs (SRS 5.4)', () => {
  it('never loads more than the expense, takes no wages, and blocks cancel', async () => {
    const e = await expense('100', 'DEVICE_PREP', 'USD'), { unit } = await device();
    const load = () => costs.addService(admin, key(), unit, { expenseId: e, amount: '60' });
    expect(ok(await Promise.allSettled([load(), load(), load()]))).toBe(1);
    expect(await cycleCost(unit)).toBe('132250'); // 100000 + 60 x 537.5
    await expect(expenses.cancel(admin, key(), e, 'mistake')).rejects.toThrow('EXPENSE_IN_USE');
    await expect(costs.addService(admin, key(), unit, { expenseId: await expense('50', 'SALARIES'), amount: '50' })).rejects.toThrow('VALIDATION_FAILED');
  });

  it('issues a part once, returns it on reversal, and protects the receipt meanwhile', async () => {
    const { unit, receiptId } = await device(), variantId = await part(2), k = key();
    const perms = new Set<string>(permissionsOf('ADMIN'));
    const added = await costs.addPart(admin, k, unit, { variantId, quantity: 2 });
    await costs.addPart(admin, k, unit, { variantId, quantity: 2 });
    expect([await onHand(variantId), await cycleCost(unit)]).toEqual(['0', '105000']);
    await expect(costs.addPart(admin, key(), unit, { variantId, quantity: 1 })).rejects.toThrow('STOCK_UNAVAILABLE');
    await expect(purchases.reverse(admin, key(), receiptId, 'wrong')).rejects.toThrow('UNIT_HAS_COSTS');
    await expect(costs.reverse(admin, new Set(permissionsOf('ACCOUNTANT')), key(), added.id, 'wrong part')).rejects.toThrow('FORBIDDEN');
    const results = await Promise.allSettled([costs.reverse(admin, perms, key(), added.id, 'wrong part'), costs.reverse(admin, perms, key(), added.id, 'wrong part')]);
    expect(ok(results)).toBe(1);
    expect([await onHand(variantId), await cycleCost(unit)]).toEqual(['2', '100000']);
    await expect(purchases.reverse(admin, key(), receiptId, 'wrong')).resolves.toBeDefined();
    await expect(costs.addPart(admin, key(), unit, { variantId, quantity: 1 })).rejects.toThrow('UNIT_NOT_IN_STOCK');
  });
});

describe('attachments and permissions (SRS 3.4, 13.2)', () => {
  const pdf = Buffer.from('%PDF-1.7\n%test');

  it('checks content and size, follows the owner permission, and cannot be changed', async () => {
    const e = await expense('10'), perms = new Set<string>(permissionsOf('ACCOUNTANT'));
    const send = (data: Buffer, k = key(), p = perms) => files.upload(admin, p, k, 'EXPENSE', e, data, 'فاتورة.pdf');
    await expect(send(Buffer.from('<html>'))).rejects.toThrow('FILE_TYPE');
    await expect(send(Buffer.concat([pdf, Buffer.alloc(5 * 1024 * 1024)]))).rejects.toThrow('FILE_TOO_LARGE');
    await expect(send(pdf, key(), new Set(permissionsOf('SALES')))).rejects.toThrow('FORBIDDEN');
    const k = key(), a = await send(pdf, k);
    expect(await send(pdf, k)).toEqual(a);
    expect((await files.content(perms, a.id)).data.equals(pdf)).toBe(true);
    await expect(prisma.attachment.delete({ where: { id: a.id } })).rejects.toThrow();
  });

  it('protects payment proofs from edits (batch 1 fix)', async () => {
    const payment = await prisma.payment.create({ data: { branchId: (await prisma.branch.findUniqueOrThrow({ where: { code: 'MAIN' } })).id,
      createdBy: admin, method: 'BANK_TRANSFER', status: 'PENDING', amount: '5', currencyCode: 'YER', paidAt: new Date() } });
    await prisma.paymentProof.create({ data: { paymentId: payment.id, bankAccountId: bank, transactionReference: key(), transferredAt: new Date() } });
    const upload = () => files.upload(admin, new Set(permissionsOf('SALES')), key(), 'PAYMENT_PROOF', payment.id, pdf, 'p.pdf');
    await upload();
    await expect(upload()).rejects.toThrow('FILE_EXISTS');
    const where = { paymentId: payment.id };
    await expect(prisma.paymentProof.update({ where, data: { transactionReference: 'x' } })).rejects.toThrow();
    await expect(prisma.paymentProof.update({ where, data: { proofFile: 'x' } })).rejects.toThrow();
    await expect(prisma.paymentProof.delete({ where })).rejects.toThrow();
  });

  it('enforces roles over HTTP, including a multipart upload and a download', async () => {
    async function signIn(role: string) {
      const phone = `7${randomInt(1e7, 1e8)}`;
      const r = await prisma.role.findUniqueOrThrow({ where: { code: role } });
      await prisma.user.create({ data: { fullName: role, phoneNormalized: `+967${phone}`, passwordHash: await hashPassword('password-123'),
        roles: { create: { roleId: r.id } } } });
      const res = await fetch(`${url}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone, password: 'password-123', clientType: 'MOBILE' }) });
      const { accessToken } = (await res.json()) as { accessToken: string };
      return (method: string, path: string, body?: object | FormData) => fetch(url + path, { method,
        body: body instanceof FormData ? body : body && JSON.stringify(body),
        headers: { authorization: `Bearer ${accessToken}`, 'idempotency-key': key(), ...(!(body instanceof FormData) && { 'content-type': 'application/json' }) } });
    }
    const sales = await signIn('SALES'), accountant = await signIn('ACCOUNTANT');
    expect((await sales('GET', '/expenses')).status).toBe(403);
    expect((await sales('GET', '/disbursements')).status).toBe(403);
    const created = await accountant('POST', '/expenses', { category: 'RENT', description: 'shop rent', amount: '50', currencyCode: 'YER', incurredAt: new Date().toISOString() });
    const { id } = (await created.json()) as { id: string };
    const paid = await accountant('POST', '/disbursements', cash('EXPENSE', id, '50'));
    expect(paid.status).toBe(201);
    expect((await accountant('POST', `/disbursements/${((await paid.json()) as { id: string }).id}/reverse`, { reason: 'mistake' })).status).toBe(403);
    expect((await accountant('POST', `/product-units/${(await device()).unit}/costs/part`, { variantId: await part(1), quantity: 1 })).status).toBe(403);
    const form = new FormData();
    form.append('file', new Blob([pdf]), 'إيصال.pdf');
    const up = await accountant('POST', `/attachments/EXPENSE/${id}`, form);
    expect(up.status).toBe(201);
    const file = ((await up.json()) as { id: string }).id;
    const down = await accountant('GET', `/attachments/${file}`);
    expect(down.headers.get('content-disposition')).toContain(encodeURIComponent('إيصال.pdf'));
    expect(Buffer.from(await down.arrayBuffer()).equals(pdf)).toBe(true);
    expect((await sales('GET', `/attachments/${file}`)).status).toBe(403);
  });
});
