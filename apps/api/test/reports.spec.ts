import 'dotenv/config';
import 'reflect-metadata';
import { Prisma } from '../src/generated/prisma/client';
import { randomInt, randomUUID as key } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { permissionsOf } from '@phoneshop/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inTransaction } from '../src/common/transaction';
import { InvoicesService } from '../src/billing/invoices.service';
import { PaymentsService } from '../src/billing/payments.service';
import { ReportsService } from '../src/reports/reports.service';
import { SalesService } from '../src/sales/sales.service';
import { ReturnsService } from '../src/returns/returns.service';
import { StockService } from '../src/stock/stock.service';
import { testSale } from './sale-fixture';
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

describe('balances match known data (SRS 12.1)', () => {
  it('customer remaining after a partial payment; paid invoices are absent', async () => {
    const invoices = app.get(InvoicesService), payments = app.get(PaymentsService);
    const issue = () => inTransaction(prisma, async (tx) => invoices.issue(tx, admin, { source: { saleId: await testSale(prisma, admin) },
      customerId: null, currencyCode: 'YER', items: [{ description: 'x', itemType: 'PRODUCT', quantity: 1, unitPrice: '1000' }] }));
    const [part, full] = [await issue(), await issue()];
    for (const [invoiceId, amount] of [[part.id, '300'], [full.id, '1000']])
      await payments.record(admin, key(), { method: 'CASH', currencyCode: 'YER', amount, allocations: [{ invoiceId, amount }] });
    const { rows } = (await app.get(ReportsService).balances()).receivables;
    expect(rows.find((r) => r.id === part.id)?.due).toBe('700.00');
    expect(rows.some((r) => r.id === full.id)).toBe(false);
  });
  it('supplier is owed only for what arrived, minus what was paid', async () => {
    const { id, item } = await order(await supplier(), await variant('ACCESSORY'), 10, '1000');
    await purchases.receive(admin, key(), id, [{ purchaseItemId: item, quantity: 4 }]);
    await pay.record(admin, key(), cash('PURCHASE', id, '1500'));
    const { rows } = (await app.get(ReportsService).balances()).supplierPayables;
    expect(rows.find((r) => r.id === id)?.due).toBe('2500.00');
  });
});

describe('profit matches known data (SRS 12.1)', () => {
  it('3000 sold - 2000 cost - 300 expense = 700, as a change in the figures of today', async () => {
    // Sales are immutable, so they cannot be back-dated: compare today's report before and after.
    const day = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10), at = new Date().toISOString();
    const report = () => app.get(ReportsService).profit(day, day);
    const before = await report();
    const variantId = await variant('ACCESSORY');
    await prisma.productVariant.update({ where: { id: variantId }, data: { salePrice: '1500', currencyCode: 'YER' } });
    const { id, item } = await order(await supplier(), variantId, 2, '1000');
    await purchases.receive(admin, key(), id, [{ purchaseItemId: item, quantity: 2 }]);
    await app.get(SalesService).create(admin, new Set(['payments.record_cash']), key(), { currencyCode: 'YER',
      items: [{ variantId, quantity: 2 }], payments: [{ method: 'CASH', currencyCode: 'YER', amount: '3000' }] });
    await expenses.create(admin, key(), { category: 'SALARIES', description: 'test', amount: '300', currencyCode: 'YER', incurredAt: at });
    const after = await report();
    const change = (k: string) => new Prisma.Decimal(after[k]).minus(before[k]).toNumber();
    expect([change('revenue'), change('goodsCost'), change('expenses'), change('profit')]).toEqual([3000, 2000, 300, 700]);
  });
});

describe('in-app notifications (SRS 13.1)', () => {
  it('a status change notifies the owner of the account', async () => {
    const phoneNormalized = `+9677${String(Date.now()).slice(-8)}`;
    const user = await prisma.user.create({ data: { fullName: 'N', phoneNormalized, passwordHash: 'x' } });
    const customer = await prisma.customer.create({ data: { fullName: 'N', phoneNormalized } });
    await prisma.customerAccount.create({ data: { customerId: customer.id, userId: user.id } });
    const { id: branchId } = await prisma.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
    const ticket = await prisma.repairTicket.create({ data: { customerId: customer.id, branchId, ticketNumber: key(), status: 'REQUESTED', createdBy: user.id,
      channel: 'WEBSITE', deviceBrand: 'b', deviceModel: 'm', problemDescription: 'p', customerNameSnapshot: 'N', contactPhoneSnapshot: phoneNormalized } });
    await prisma.repairStatusHistory.create({ data: { repairTicketId: ticket.id, toStatus: 'CANCELLED', changedBy: user.id } });
    expect(await prisma.notification.findMany({ where: { userId: user.id } })).toMatchObject([{ type: 'repair.CANCELLED', body: ticket.ticketNumber }]);
  });
});

const today = () => new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);
const change = async (work: () => Promise<unknown>) => {
  const report = () => app.get(ReportsService).profit(today(), today());
  const before = await report();
  await work();
  const after = await report();
  return (k: string) => new Prisma.Decimal(after[k]).minus(before[k]).toNumber();
};

describe('the rest of the profit figures', () => {
  it('accepted return, stock loss and repair parts', async () => {
    const stock = app.get(StockService), returns = app.get(ReturnsService);
    const variantId = await variant('ACCESSORY');
    await prisma.productVariant.update({ where: { id: variantId }, data: { salePrice: '1500', currencyCode: 'YER' } });
    const { id, item } = await order(await supplier(), variantId, 5, '1000');
    await purchases.receive(admin, key(), id, [{ purchaseItemId: item, quantity: 5 }]);
    const { id: branchId } = await prisma.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
    const d = await change(async () => {
      const sale = await app.get(SalesService).create(admin, new Set(['payments.record_cash']), key(), { currencyCode: 'YER',
        items: [{ variantId, quantity: 2 }], payments: [{ method: 'CASH', currencyCode: 'YER', amount: '3000' }] });
      const line = await prisma.saleItem.findFirstOrThrow({ where: { saleId: sale.id } });
      const back = await returns.create(admin, key(), { saleId: sale.id, reason: 'test return', items: [{ saleItemId: line.id, quantity: 1 }] });
      const returned = await prisma.salesReturnItem.findFirstOrThrow({ where: { salesReturnId: back.id } });
      await returns.accept(admin, key(), back.id, { items: [{ id: returned.id, itemCondition: 'ok', restockDecision: 'RESTOCK' }] });
      const loss = await stock.request(admin, key(), { variantId, quantityDelta: -1, reason: 'broken' });
      await stock.approve(admin, key(), loss.id);
      const customer = await prisma.customer.create({ data: { fullName: 'R', phoneNormalized: `+9677${randomInt(1e7, 1e8)}` } });
      const ticket = await prisma.repairTicket.create({ data: { customerId: customer.id, branchId, createdBy: admin, ticketNumber: key(), status: 'REQUESTED',
        channel: 'WEBSITE', deviceBrand: 'b', deviceModel: 'm', problemDescription: 'p', customerNameSnapshot: 'R', contactPhoneSnapshot: '+967700000000' } });
      await prisma.repairStatusHistory.create({ data: { repairTicketId: ticket.id, toStatus: 'CANCELLED', changedBy: admin } });
      await prisma.stockMovement.create({ data: { branchId, variantId, movementType: 'REPAIR_PART', quantity: -1, sourceType: 'REPAIR_TICKET',
        sourceId: ticket.id, performedBy: admin, reason: 'test', unitCostYER: '500' } });
    });
    expect(['revenue', 'returns', 'goodsCost', 'stockLoss', 'partsCost'].map(d)).toEqual([3000, 1500, 1000, 1000, 500]);
  });
  it('paying a USD order at a higher rate is an exchange loss', async () => {
    const rates = app.get(ExchangeRatesService);
    const rate = (r: string) => rates.approve(admin, key(), { fromCurrency: 'USD', rate: r, confirmLargeChange: true });
    await rate('500');
    const { id, item } = await order(await supplier(), await variant('ACCESSORY'), 1, '10', 'USD');
    await purchases.receive(admin, key(), id, [{ purchaseItemId: item, quantity: 1 }]);
    await rate('520');
    const d = await change(() => pay.record(admin, key(), cash('PURCHASE', id, '10', 'USD')));
    expect(d('exchangeDifference')).toBe(-200);
  });
  it('money beyond the allocation shows as customer credit, and the customer is notified', async () => {
    const phoneNormalized = `+9677${randomInt(1e7, 1e8)}`;
    const user = await prisma.user.create({ data: { fullName: 'P', phoneNormalized, passwordHash: 'x' } });
    const customer = await prisma.customer.create({ data: { fullName: 'P', phoneNormalized } });
    await prisma.customerAccount.create({ data: { customerId: customer.id, userId: user.id } });
    const invoice = await inTransaction(prisma, async (tx) => app.get(InvoicesService).issue(tx, admin, { source: { saleId: await testSale(prisma, admin) },
      customerId: customer.id, currencyCode: 'YER', items: [{ description: 'x', itemType: 'PRODUCT', quantity: 1, unitPrice: '300' }] }));
    const payment = await app.get(PaymentsService).record(admin, key(), { method: 'CASH', currencyCode: 'YER', amount: '300',
      allocations: [{ invoiceId: invoice.id, amount: '300' }] });
    // A reversed allocation (cancelled invoice) leaves the money with the customer.
    await prisma.paymentAllocation.updateMany({ where: { paymentId: payment.id }, data: { reversedAt: new Date(), reversedBy: admin, reversalReason: 'test' } });
    const { rows } = (await app.get(ReportsService).balances()).unallocatedCredit;
    expect(rows.find((r) => r.id === payment.id)?.due).toBe('300.00');
    expect(await prisma.notification.findMany({ where: { userId: user.id } })).toMatchObject([{ type: 'payment.CONFIRMED' }]);
  });
});
