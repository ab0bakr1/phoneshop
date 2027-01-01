import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID as key } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PERMISSIONS } from '@phoneshop/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { hashPassword } from '../src/auth/auth.service';
import { PaymentsService } from '../src/billing/payments.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { NewEstimate, RepairsService } from '../src/repairs/repairs.service';
import { SalesService } from '../src/sales/sales.service';
import { seed } from '../src/seed-data';
import { StockService } from '../src/stock/stock.service';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let app: INestApplication, prisma: PrismaService, repairs: RepairsService, payments: PaymentsService, stock: StockService, admin: string;
const all = new Set<string>(PERMISSIONS);
beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.init();
  prisma = app.get(PrismaService); repairs = app.get(RepairsService); payments = app.get(PaymentsService); stock = app.get(StockService);
  await seed(prisma);
  await prisma.systemSetting.deleteMany({ where: { key: { in: ['tax.ratePercent', 'warranty.repairDays'] } } });
  admin = (await prisma.user.create({ data: { fullName: 'R', phoneNormalized: `+9677${randomInt(1e7, 1e8)}`, passwordHash: 'x' } })).id;
});
afterAll(() => app.close());

const customer = async () => (await prisma.customer.create({ data: { fullName: 'C', phoneNormalized: `+9677${randomInt(1e7, 1e8)}` } })).id;
const intake = async (extra: { customerId?: string; relatedTicketId?: string } = {}) => (await repairs.intake(admin, key(), {
  customerId: extra.customerId ?? await customer(), relatedTicketId: extra.relatedTicketId, deviceBrand: 'B', deviceModel: 'M',
  problemDescription: 'broken', conditionOnIntake: 'scratched', accessoriesReceived: 'none' })).id;
const quote = (price: string, extra: Partial<NewEstimate> = {}): NewEstimate => ({ currencyCode: 'YER',
  validUntil: new Date(Date.now() + 86_400_000).toISOString(), items: [{ itemType: 'SERVICE', description: 'work', quantity: 1, unitPrice: price }], ...extra });
const estimate = (id: string, price: string, extra: Partial<NewEstimate> = {}) => repairs.estimate(admin, all, key(), id, quote(price, extra));
const approve = (id: string, estimateId: string, k = key()) => repairs.approve(admin, k, id, { estimateId, approvalChannel: 'IN_STORE' });
async function approved(price = '1000') {
  const id = await intake();
  await repairs.diagnose(admin, key(), id, 'screen');
  const e = await estimate(id, price);
  const { invoiceId } = await approve(id, e.id);
  return { id, invoiceId, estimateId: e.id };
}
const move = (id: string, to: 'IN_REPAIR' | 'TESTING' | 'READY') => repairs.move(admin, key(), id, to);
const pay = (invoiceId: string, amount: string) => payments.record(admin, key(),
  { method: 'CASH', currencyCode: 'YER', amount, allocations: [{ invoiceId, amount }] });
const status = async (id: string) => (await prisma.repairTicket.findUniqueOrThrow({ where: { id } })).status;
const live = (id: string) => prisma.invoice.findMany({ where: { repairTicketId: id, status: 'ISSUED' } });
const ok = (r: PromiseSettledResult<unknown>[]) => r.filter((x) => x.status === 'fulfilled').length;
async function part(quantity: number) {
  const category = await prisma.category.create({ data: { name: key() } });
  const brand = await prisma.brand.create({ data: { name: key() } });
  const product = await prisma.product.create({ data: { name: 'Screen', productType: 'SPARE_PART', categoryId: category.id, brandId: brand.id } });
  const v = await prisma.productVariant.create({ data: { productId: product.id, sku: key(), salePrice: '500', currencyCode: 'YER' } });
  await stock.opening(admin, key(), { variantId: v.id, quantity, reason: 'test', unitCost: '300', currencyCode: 'YER' });
  return v.id;
}
const onHand = async (variantId: string) => (await prisma.inventory.findFirstOrThrow({ where: { variantId } })).quantity.toFixed();
async function ready(id: string) {
  await move(id, 'TESTING');
  await repairs.test(admin, key(), id, { testName: 'screen', result: 'PASS' });
  await move(id, 'READY');
}

describe('approval and invoice (SRS 8.3, 14.8)', () => {
  it('blocks repair before approval, then bills once under concurrent approvals', async () => {
    const id = await intake();
    await repairs.diagnose(admin, key(), id, 'screen');
    await expect(move(id, 'IN_REPAIR')).rejects.toMatchObject({ code: 'REPAIR_NOT_AUTHORIZED' });
    const e = await estimate(id, '1000');
    expect(ok(await Promise.allSettled([approve(id, e.id), approve(id, e.id)]))).toBe(1);
    expect(await live(id)).toHaveLength(1);
    await move(id, 'IN_REPAIR');
  });

  it('refuses an old or expired version', async () => {
    const id = await intake();
    await repairs.diagnose(admin, key(), id, 'screen');
    const first = await estimate(id, '1000');
    const second = await estimate(id, '1200', { validUntil: new Date(Date.now() + 700).toISOString() });
    await expect(approve(id, first.id)).rejects.toMatchObject({ code: 'ESTIMATE_OUTDATED' });
    await new Promise((r) => setTimeout(r, 900));
    await expect(approve(id, second.id)).rejects.toMatchObject({ code: 'ESTIMATE_EXPIRED' });
    expect(await live(id)).toHaveLength(0);
  });

  it('replaces the invoice atomically; excess becomes one pending refund', async () => {
    const { id, invoiceId } = await approved('1000');
    await pay(invoiceId, '900');
    await move(id, 'IN_REPAIR');
    const cheaper = await estimate(id, '600');
    await expect(move(id, 'TESTING')).rejects.toMatchObject({ code: 'REPAIR_STATE' });
    const k = key();
    const result = await approve(id, cheaper.id, k);
    expect(await approve(id, cheaper.id, k)).toEqual(result);
    const invoices = await live(id);
    expect(invoices).toHaveLength(1);
    expect(invoices[0].replacesInvoiceId).toBe(invoiceId);
    const view = await repairs.get(id, false);
    expect(view.invoices.find((i) => i.status === 'ISSUED')).toMatchObject({ paidAmount: '600', paymentStatus: 'PAID' });
    const mine = await prisma.paymentAllocation.findFirstOrThrow({ where: { invoiceId: invoices[0].id } });
    const due = await prisma.refund.findMany({ where: { paymentId: mine.paymentId } });
    expect(due.map((r) => [r.status, r.amount.toFixed()])).toEqual([['PENDING', '300']]);
  });

  it('moves a pending transfer to the replacement, and keeps approved quotes unchangeable', async () => {
    const { id, invoiceId, estimateId } = await approved('1000');
    const account = await prisma.bankAccount.create({ data: { bankName: 'B', accountName: 'A', accountNumber: key() } });
    const { id: paymentId } = await payments.record(admin, key(), { method: 'BANK_TRANSFER', currencyCode: 'YER', amount: '500',
      allocations: [{ invoiceId, amount: '500' }], transfer: { bankAccountId: account.id, transactionReference: key(), transferredAt: new Date().toISOString() } });
    await approve(id, (await estimate(id, '800')).id);
    const [next] = await live(id);
    await payments.verify(admin, key(), paymentId, {});
    expect((await repairs.get(id, false)).invoices.find((i) => i.id === next.id)).toMatchObject({ paidAmount: '500', remainingAmount: '300' });
    await expect(prisma.repairEstimate.update({ where: { id: estimateId }, data: { totalAmount: 1 } })).rejects.toThrow();
  });

  it('bills a fee on rejection and closes the ticket', async () => {
    const { id, invoiceId } = await approved('1000');
    const fee = await estimate(id, '100', { closesAs: 'REJECTED' });
    await approve(id, fee.id);
    expect(await status(id)).toBe('REJECTED');
    const invoices = await live(id);
    expect(invoices.map((i) => [i.totalAmount.toFixed(), i.replacesInvoiceId])).toEqual([['100', invoiceId]]);
  });

  it('cancels the invoice when nothing is owed', async () => {
    const { id, invoiceId } = await approved();
    await pay(invoiceId, '400');
    await repairs.close(admin, all, key(), id, { status: 'CANCELLED', reason: 'changed mind' });
    expect(await live(id)).toHaveLength(0);
    expect(await prisma.paymentAllocation.count({ where: { invoiceId, reversedAt: null } })).toBe(0);
  });
});

describe('spare parts (SRS 8.5, 14.4)', () => {
  it('deducts once per key and never below zero', async () => {
    const { id } = await approved();
    await move(id, 'IN_REPAIR');
    const variantId = await part(2), k = key();
    const first = await repairs.consumePart(admin, k, id, { variantId, quantity: 1 });
    expect(await repairs.consumePart(admin, k, id, { variantId, quantity: 1 })).toEqual(first);
    expect(await onHand(variantId)).toBe('1');
    const other = await approved();
    await move(other.id, 'IN_REPAIR');
    expect(ok(await Promise.allSettled([id, other.id].map((t) => repairs.consumePart(admin, key(), t, { variantId, quantity: 1 }))))).toBe(1);
    expect(await onHand(variantId)).toBe('0');
    expect(ok(await Promise.allSettled([1, 2].map(() => repairs.returnPart(admin, key(), id, first.id, 'not fitted'))))).toBe(1);
    expect(await onHand(variantId)).toBe('1');
    expect((await repairs.get(id, true)).parts.find((p) => p.id === first.id)).toMatchObject({ unitCostYER: '300' });
  });
});

describe('delivery and warranty (SRS 8.2, 11.1)', () => {
  it('needs passing tests, full payment, then starts the warranty; rework is free and adds none', async () => {
    const customerId = await customer();
    const id = await intake({ customerId });
    await repairs.diagnose(admin, key(), id, 'screen');
    const { invoiceId } = await approve(id, (await estimate(id, '1000')).id);
    await move(id, 'IN_REPAIR');
    await move(id, 'TESTING');
    await repairs.test(admin, key(), id, { testName: 'touch', result: 'FAIL' });
    await expect(move(id, 'READY')).rejects.toMatchObject({ code: 'REPAIR_TESTS' });
    await repairs.test(admin, key(), id, { testName: 'touch', result: 'PASS' });
    await move(id, 'READY');
    const hand = (permissions: Set<string>, extra = {}) =>
      repairs.handover(admin, permissions, key(), id, { personName: 'C', warrantyDays: 30, ...extra });
    await expect(hand(new Set(), { unpaidReason: 'friend' })).rejects.toMatchObject({ code: 'REPAIR_UNPAID' });
    await pay(invoiceId, '1000');
    await hand(new Set());
    const w = (await repairs.get(id, false)).warranty!;
    expect(w.endsAt.getTime() - w.startsAt.getTime()).toBe(30 * 86_400_000);

    // SRS 11.1, 17.9: a repair warranty is found by ticket number and by invoice number.
    const { ticketNumber } = await prisma.repairTicket.findUniqueOrThrow({ where: { id } });
    const { invoiceNumber } = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    for (const q of [ticketNumber, invoiceNumber])
      expect(await app.get(SalesService).warranties(q)).toEqual([expect.objectContaining(
        { warrantyType: 'REPAIR', repairTicketId: id, saleId: null, ticketNumber, invoiceNumber })]);

    const rework = await intake({ customerId, relatedTicketId: id });
    await repairs.diagnose(admin, key(), rework, 'again');
    await approve(rework, (await estimate(rework, '0')).id);
    await move(rework, 'IN_REPAIR');
    await ready(rework);
    await repairs.handover(admin, new Set(), key(), rework, { personName: 'C', warrantyDays: 30 });
    expect((await repairs.get(rework, false)).warranty).toBeNull();
  });

  it('lets only the override permission hand over with a balance, and returns unrepaired devices', async () => {
    const { id } = await approved();
    await move(id, 'IN_REPAIR');
    await ready(id);
    await repairs.handover(admin, all, key(), id, { personName: 'C', unpaidReason: 'approved by owner' });
    expect(await status(id)).toBe('DELIVERED');
    const other = await intake();
    await repairs.close(admin, all, key(), other, { status: 'CANCELLED', reason: 'took it back' });
    await repairs.handover(admin, new Set(), key(), other, { personName: 'C' });
    expect(await status(other)).toBe('CANCELLED');
  });

  it('bills the primary file when the customer was merged after intake', async () => {
    const from = await customer(), to = await customer();
    const id = await intake({ customerId: from });
    await repairs.diagnose(admin, key(), id, 'screen');
    await prisma.customer.update({ where: { id: from }, data: { mergedIntoCustomerId: to } });
    await approve(id, (await estimate(id, '50')).id);
    expect((await live(id))[0].customerId).toBe(to);
  });
});

describe('repair permissions over HTTP (SRS 3.4)', () => {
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

  it('keeps roles apart and protects the repair invoice and the unpaid override', async () => {
    const seller = await signIn('SALES'), tech = await signIn('TECHNICIAN'), accountant = await signIn('ACCOUNTANT');
    const { id, invoiceId } = await approved();
    expect((await accountant('GET', `/repairs/${id}`)).status).toBe(403);
    expect((await seller('POST', `/repairs/${id}/move`, { to: 'IN_REPAIR' })).status).toBe(403);
    expect((await seller('POST', `/repairs/${id}/close`, { status: 'UNREPAIRABLE', reason: 'no parts' })).status).toBe(403);
    expect((await accountant('POST', `/invoices/${invoiceId}/cancel`, { reason: 'mistake' })).status).toBe(409);
    expect((await tech('POST', `/repairs/${id}/move`, { to: 'IN_REPAIR' })).status).toBe(200);
    await ready(id);
    expect((await tech('POST', `/repairs/${id}/handover`, { personName: 'C', unpaidReason: 'friend' })).status).toBe(409);
    expect((await (await tech('GET', `/repairs/${id}`)).json() as object)).toHaveProperty('ticketNumber');
  });
});
