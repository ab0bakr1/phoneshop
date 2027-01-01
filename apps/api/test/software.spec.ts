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
import { NewEstimate } from '../src/repairs/quoting.service';
import { RepairsService } from '../src/repairs/repairs.service';
import { seed } from '../src/seed-data';
import { SoftwareService } from '../src/software/software.service';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let app: INestApplication, prisma: PrismaService, software: SoftwareService, repairs: RepairsService, payments: PaymentsService, admin: string;
const all = new Set<string>(PERMISSIONS);
beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.init();
  prisma = app.get(PrismaService); software = app.get(SoftwareService); repairs = app.get(RepairsService); payments = app.get(PaymentsService);
  await seed(prisma);
  await prisma.systemSetting.deleteMany({ where: { key: 'tax.ratePercent' } });
  admin = (await prisma.user.create({ data: { fullName: 'S', phoneNormalized: `+9677${randomInt(1e7, 1e8)}`, passwordHash: 'x' } })).id;
});
afterAll(() => app.close());

const device = async () => ({ customerId: (await prisma.customer.create({ data: { fullName: 'C', phoneNormalized: `+9677${randomInt(1e7, 1e8)}` } })).id,
  deviceBrand: 'B', deviceModel: 'M', problemDescription: 'boot loop', conditionOnIntake: 'ok', accessoriesReceived: 'none' });
const intake = async () => (await software.intake(admin, key(), await device())).id;
const quote = (price: string, extra: Partial<NewEstimate> = {}): NewEstimate => ({ currencyCode: 'YER',
  validUntil: new Date(Date.now() + 86_400_000).toISOString(), items: [{ itemType: 'SERVICE', description: 'work', quantity: 1, unitPrice: price }], ...extra });
const estimate = (id: string, price: string, extra: Partial<NewEstimate> = {}) => software.estimate(admin, all, key(), id, quote(price, extra));
const approve = (id: string, estimateId: string) => software.approve(admin, key(), id, { estimateId, approvalChannel: 'IN_STORE' });
const move = (id: string, to: 'IN_PROGRESS' | 'TESTING' | 'READY') => software.move(admin, key(), id, to);
const pass = (id: string) => software.test(admin, key(), id, { testName: 'boot', result: 'PASS' });
const live = (id: string) => prisma.invoice.findMany({ where: { softwareRequestId: id, status: 'ISSUED' } });
const pay = (invoiceId: string, amount: string) => payments.record(admin, key(),
  { method: 'CASH', currencyCode: 'YER', amount, allocations: [{ invoiceId, amount }] });
const ok = (r: PromiseSettledResult<unknown>[]) => r.filter((x) => x.status === 'fulfilled').length;
async function started(price = '1000') {
  const id = await intake();
  const { invoiceId } = await approve(id, (await estimate(id, price)).id);
  await move(id, 'IN_PROGRESS');
  return { id, invoiceId };
}

describe('authorization before work (SRS 8.6, 14.8, 17.6)', () => {
  it('quotes straight after intake, blocks work until approval, and bills once', async () => {
    const id = await intake();
    await expect(move(id, 'IN_PROGRESS')).rejects.toMatchObject({ code: 'SOFTWARE_NOT_AUTHORIZED' });
    const e = await estimate(id, '1000');
    await expect(move(id, 'IN_PROGRESS')).rejects.toMatchObject({ code: 'SOFTWARE_NOT_AUTHORIZED' });
    expect(ok(await Promise.allSettled([approve(id, e.id), approve(id, e.id)]))).toBe(1);
    expect(await live(id)).toHaveLength(1);
    await move(id, 'IN_PROGRESS');
  });

  it('stops work on a new price and replaces the invoice, refunding the excess', async () => {
    const { id, invoiceId } = await started('1000');
    await pay(invoiceId, '900');
    const cheaper = await estimate(id, '600');
    await expect(move(id, 'TESTING')).rejects.toMatchObject({ code: 'SOFTWARE_STATE' });
    await approve(id, cheaper.id);
    const [invoice] = await live(id);
    expect(invoice.replacesInvoiceId).toBe(invoiceId);
    const mine = await prisma.paymentAllocation.findFirstOrThrow({ where: { invoiceId: invoice.id } });
    expect((await prisma.refund.findMany({ where: { paymentId: mine.paymentId } })).map((r) => r.amount.toFixed())).toEqual(['300']);
  });

  it('refuses parts, repair services and free quotes', async () => {
    const id = await intake();
    const repairService = await prisma.service.create({ data: { code: `R${randomInt(1e8)}`, nameAr: 'ص', nameEn: 'r', serviceType: 'REPAIR', price: 1, currencyCode: 'YER' } });
    const line = { description: 'x', quantity: 1, unitPrice: '10' };
    await expect(estimate(id, '10', { items: [{ ...line, itemType: 'PART' }] })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(estimate(id, '10', { items: [{ ...line, itemType: 'SERVICE', serviceId: repairService.id }] })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(estimate(id, '0')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('cancels the invoice when nothing is owed', async () => {
    const { id, invoiceId } = await started();
    await pay(invoiceId, '400');
    await software.close(admin, all, key(), id, { status: 'UNREPAIRABLE', reason: 'locked device' });
    expect(await live(id)).toHaveLength(0);
    expect(await prisma.paymentAllocation.count({ where: { invoiceId, reversedAt: null } })).toBe(0);
  });
});

describe('jobs and data consent (SRS 8.6)', () => {
  it('needs consent before DONE, no pending job before READY, and never changes a finished job', async () => {
    const { id } = await started();
    const job = await software.addJob(admin, key(), id, { serviceType: 'FACTORY_RESET', description: 'reset' });
    const done = () => software.completeJob(admin, key(), id, job.id, { status: 'DONE' });
    await expect(done()).rejects.toMatchObject({ code: 'SOFTWARE_CONSENT' });
    await expect(prisma.softwareJob.update({ where: { id: job.id }, data: { status: 'DONE', completedBy: admin, completedAt: new Date() } })).rejects.toThrow();
    await move(id, 'TESTING');
    await pass(id);
    await expect(move(id, 'READY')).rejects.toMatchObject({ code: 'SOFTWARE_JOBS_PENDING' });
    await software.consent(admin, key(), id, job.id, 'signed form 12');
    await done();
    await expect(done()).rejects.toMatchObject({ code: 'SOFTWARE_JOB' });
    await expect(prisma.softwareJob.update({ where: { id: job.id }, data: { consentReference: 'other' } })).rejects.toThrow();
    await move(id, 'READY');
  });

  it('lets a refused job be closed as FAILED, and SETUP run without consent', async () => {
    const { id } = await started();
    const transfer = await software.addJob(admin, key(), id, { serviceType: 'DATA_TRANSFER', description: 'copy' });
    const setup = await software.addJob(admin, key(), id, { serviceType: 'SETUP', description: 'setup' });
    await software.completeJob(admin, key(), id, transfer.id, { status: 'FAILED' });
    await software.completeJob(admin, key(), id, setup.id, { status: 'DONE' });
  });

  it('applies the same rules to software work on a repair ticket', async () => {
    const id = (await repairs.intake(admin, key(), await device())).id;
    const job = { serviceType: 'OS_INSTALL' as const, description: 'reinstall', consentReference: 'signed' };
    await repairs.diagnose(admin, key(), id, 'os');
    const e = await repairs.estimate(admin, all, key(), id, quote('500'));
    await repairs.approve(admin, key(), id, { estimateId: e.id, approvalChannel: 'PHONE' });
    await expect(repairs.addJob(admin, key(), id, job)).rejects.toMatchObject({ code: 'REPAIR_STATE' });
    await repairs.move(admin, key(), id, 'IN_REPAIR');
    const added = await repairs.addJob(admin, key(), id, job);
    await repairs.move(admin, key(), id, 'TESTING');
    await repairs.test(admin, key(), id, { testName: 'boot', result: 'PASS' });
    await expect(repairs.move(admin, key(), id, 'READY')).rejects.toMatchObject({ code: 'SOFTWARE_JOBS_PENDING' });
    await repairs.completeJob(admin, key(), id, added.id, { status: 'DONE' });
    await repairs.move(admin, key(), id, 'READY');
  });
});

describe('delivery and permissions (SRS 3.4, 8.2, 11.1)', () => {
  it('needs a passing test and full payment, and creates no warranty', async () => {
    const { id, invoiceId } = await started();
    await move(id, 'TESTING');
    await expect(move(id, 'READY')).rejects.toMatchObject({ code: 'SOFTWARE_TESTS' });
    await pass(id);
    await move(id, 'READY');
    const hand = () => software.handover(admin, new Set(), key(), id, { personName: 'C', unpaidReason: 'friend' });
    await expect(hand()).rejects.toMatchObject({ code: 'SOFTWARE_UNPAID' });
    const before = await prisma.warranty.count();
    await pay(invoiceId, '1000');
    await hand();
    expect(await prisma.warranty.count()).toBe(before);
    expect((await software.get(id)).status).toBe('DELIVERED');
  });

  it('keeps roles apart over HTTP and protects the software invoice', async () => {
    await app.listen(0);
    const url = (await app.getUrl()).replace('[::1]', 'localhost');
    const signIn = async (role: string) => {
      const phone = `7${randomInt(1e7, 1e8)}`;
      const r = await prisma.role.findUniqueOrThrow({ where: { code: role } });
      await prisma.user.create({ data: { fullName: role, phoneNormalized: `+967${phone}`, passwordHash: await hashPassword('password-123'),
        roles: { create: { roleId: r.id } } } });
      const res = await fetch(`${url}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone, password: 'password-123', clientType: 'MOBILE' }) });
      const { accessToken } = (await res.json()) as { accessToken: string };
      return (method: string, path: string, body?: object) => fetch(url + path, { method, body: body && JSON.stringify(body),
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', 'idempotency-key': key() } });
    };
    const seller = await signIn('SALES'), accountant = await signIn('ACCOUNTANT'), tech = await signIn('TECHNICIAN');
    const { id, invoiceId } = await started();
    expect((await accountant('GET', `/software-requests/${id}`)).status).toBe(403);
    expect((await seller('POST', `/software-requests/${id}/jobs`, { serviceType: 'SETUP', description: 'x' })).status).toBe(403);
    expect((await tech('POST', `/software-requests/${id}/jobs`, { serviceType: 'SETUP', description: 'x' })).status).toBe(201);
    expect((await accountant('POST', `/invoices/${invoiceId}/cancel`, { reason: 'mistake' })).status).toBe(409);
    expect((await seller('GET', `/software-requests?q=nothing`)).status).toBe(200);
  });
});
