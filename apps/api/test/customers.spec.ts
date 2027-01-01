import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { phoneSearchDigits } from '@phoneshop/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService, hashPassword } from '../src/auth/auth.service';
import { customerGroupIds } from '../src/customers/customer-group';
import { CustomersService } from '../src/customers/customers.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { seed } from '../src/seed-data';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let app: INestApplication, url: string, prisma: PrismaService, customers: CustomersService, admin: string;
const PASS = 'Passw0rd!';

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  url = (await app.getUrl()).replace('[::1]', 'localhost');
  prisma = app.get(PrismaService); customers = app.get(CustomersService);
  await seed(prisma);
  admin = (await makeUser('ADMIN')).id;
});
afterAll(() => app.close());

const newPhone = () => `7${randomInt(10_000_000, 99_999_999)}`;
async function makeUser(role?: string) {
  const phone = `+967${newPhone()}`;
  const found = role ? await prisma.role.findUniqueOrThrow({ where: { code: role } }) : null;
  const user = await prisma.user.create({ data: { fullName: role ?? 'customer', phoneNormalized: phone,
    passwordHash: await hashPassword(PASS), roles: found ? { create: { roleId: found.id } } : undefined } });
  return { ...user, phone };
}
const make = async (fullName = 'عميل', phone = newPhone()) => (await customers.create(admin, randomUUID(), { fullName, phone })).id;
const merge = (target: string, source: string, key: string = randomUUID()) =>
  customers.merge(admin, key, target, source, 'طابقت البطاقة الشخصية');
const giveAccount = async (customerId: string) =>
  prisma.customerAccount.create({ data: { customerId, userId: (await makeUser()).id } });
const mergeLogs = (entityId: string) => prisma.auditLog.findMany({ where: { entityId, action: 'CUSTOMER_MERGE' } });

describe('phones (SRS 14.1)', () => {
  it('reads partial search text in any digit form', () => {
    expect(phoneSearchDigits('0771 234')).toBe('771234');
    expect(phoneSearchDigits('٧٧١٢')).toBe('7712');
    expect(phoneSearchDigits('00967771')).toBe('967771');
    expect(phoneSearchDigits('أحمد 2')).toBeNull();
  });

  it('warns about an existing number in any format, and allows it on confirmation', async () => {
    const phone = newPhone();
    const first = await make('أول', phone);
    const again = { fullName: 'ثان', phone: `00967${phone}` };
    const key = randomUUID();
    await expect(customers.create(admin, key, again)).rejects.toMatchObject({
      code: 'CUSTOMER_PHONE_EXISTS', details: { matches: [{ id: first }] } });
    await expect(customers.create(admin, key, { ...again, allowDuplicate: true })).resolves.toHaveProperty('id');
    const other = await make();
    await expect(customers.update(admin, other, { phone })).rejects.toMatchObject({ code: 'CUSTOMER_PHONE_EXISTS' });
  });

  it('creates one file when two staff enter the same new number at once', async () => {
    const phone = newPhone();
    const r = await Promise.allSettled([make('a', phone), make('b', phone)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.customer.count({ where: { phoneNormalized: `+967${phone}` } })).toBe(1);
  });
});

describe('name search (SRS 3.1)', () => {
  const found = async (q: string) => (await customers.list(q, 1)).map((c) => c.id);

  it('ignores hamza forms and ta marbuta both ways, and keeps the name as typed', async () => {
    const tag = randomUUID().slice(0, 8).replace(/[0-9]/g, 'z');
    const id = await make(`أحمد إسماعيل فاطمة رؤى ${tag}`);
    for (const q of [`احمد اسماعيل فاطمه روى ${tag}`, 'فاطمه', 'آحمد'])
      expect(await found(q)).toContain(id);
    expect((await customers.get(id)).fullName).toBe(`أحمد إسماعيل فاطمة رؤى ${tag}`);
    await customers.update(admin, id, { fullName: `آمنة ${tag}` });
    expect(await found(`امنه ${tag.toUpperCase()}`)).toEqual([id]);
  });

  it('finds the primary file by the name of a merged one', async () => {
    const tag = randomUUID().slice(0, 8).replace(/[0-9]/g, 'z');
    const [target, source] = [await make('أساسي'), await make(`أسامة ${tag}`)];
    await merge(target, source);
    expect(await found(`اسامه ${tag}`)).toEqual([target]);
  });
});

describe('addresses', () => {
  it('deletes an address and keeps its text in the audit log (SRS 13.3)', async () => {
    const id = await make();
    const { id: addressId } = await customers.addAddress(admin, randomUUID(), id, { address: 'تعز - شارع جمال' });
    await customers.removeAddress(admin, id, addressId);
    expect(await prisma.customerAddress.count({ where: { customerId: id } })).toBe(0);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: id, action: 'CUSTOMER_ADDRESS_REMOVE' } });
    expect(log.beforeData).toEqual({ addressId, address: 'تعز - شارع جمال' });
  });
});

describe('merge (SRS 3.1)', () => {
  it('keeps records in place, finds the primary by the old phone, and audits the verification', async () => {
    const phone = newPhone();
    const [target, source] = [await make('أساسي'), await make('مكرر', phone)];
    await customers.addAddress(admin, randomUUID(), source, { address: 'صنعاء - حدة' });
    await merge(target, source);
    expect((await customers.list(phone, 1)).map((c) => c.id)).toEqual([target]);
    expect((await customers.get(target)).addresses).toMatchObject([{ own: false, isDefault: false }]);
    expect(await prisma.customerAddress.count({ where: { customerId: source } })).toBe(1);
    expect(await customerGroupIds(prisma, source)).toEqual([target, source]);
    const [log] = await mergeLogs(source);
    expect(log).toMatchObject({ userId: admin, afterData: { targetId: target, verificationNote: 'طابقت البطاقة الشخصية' } });
  });

  it('never builds chains', async () => {
    const [a, b, c] = [await make(), await make(), await make()];
    await merge(b, a);
    await merge(c, b);
    expect((await customers.get(a)).mergedInto?.id).toBe(c);
    expect((await customerGroupIds(prisma, c)).sort()).toEqual([a, b, c].sort());
  });

  it('rejects self merge and any change to a merged file', async () => {
    const [a, b, c] = [await make(), await make(), await make()];
    expect(() => merge(a, a)).toThrow(expect.objectContaining({ code: 'MERGE_SAME_CUSTOMER' }));
    await merge(b, a);
    const merged = { code: 'CUSTOMER_MERGED' };
    await expect(merge(c, a)).rejects.toMatchObject(merged);
    await expect(merge(a, c)).rejects.toMatchObject(merged);
    await expect(customers.update(admin, a, { fullName: 'x y' })).rejects.toMatchObject(merged);
    await expect(customers.addAddress(admin, randomUUID(), a, { address: 'عدن' })).rejects.toMatchObject(merged);
  });

  it('moves a single account, and refuses two', async () => {
    const [target, source, other] = [await make(), await make(), await make()];
    const account = await giveAccount(source);
    await merge(target, source);
    expect((await prisma.customerAccount.findUniqueOrThrow({ where: { id: account.id } })).customerId).toBe(target);
    await giveAccount(other);
    await expect(merge(target, other)).rejects.toMatchObject({ code: 'MERGE_BOTH_HAVE_ACCOUNTS' });
    expect((await customers.get(other)).mergedInto).toBeNull();
  });

  it('lets only one of two concurrent merges of the same file win', async () => {
    const [a, b, c] = [await make(), await make(), await make()];
    const r = await Promise.allSettled([merge(b, a), merge(c, a)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await mergeLogs(a)).toHaveLength(1);
  });

  it('lets only one of two opposite merges win', async () => {
    const [a, b] = [await make(), await make()];
    const r = await Promise.allSettled([merge(a, b), merge(b, a)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.customer.count({ where: { id: { in: [a, b] }, mergedIntoCustomerId: null } })).toBe(1);
  });

  it('runs once when the same request is resent (SRS 14.5)', async () => {
    const [a, b] = [await make(), await make()];
    const key = randomUUID();
    const r = await Promise.all([merge(a, b, key), merge(a, b, key)]);
    expect(r).toEqual([{ id: a }, { id: a }]);
    expect(await mergeLogs(b)).toHaveLength(1);
  });
});

describe('RBAC over HTTP (SRS 3.4)', () => {
  const as = async (role: string) => {
    const t = await app.get(AuthService).login((await makeUser(role)).phone, PASS, 'MOBILE');
    return (method: string, path: string, body?: object) => fetch(url + path, { method,
      headers: { authorization: `Bearer ${t.accessToken}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: body && JSON.stringify(body) });
  };

  it('lets a technician add a customer but not merge; blocks the accountant', async () => {
    const tech = await as('TECHNICIAN');
    const body = { fullName: 'زبون صيانة', phone: newPhone() };
    expect((await tech('POST', '/customers', body)).status).toBe(201);
    const dup = await tech('POST', '/customers', body);
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ code: 'CUSTOMER_PHONE_EXISTS', details: { matches: [{ fullName: 'زبون صيانة' }] } });
    const [a, b] = [await make(), await make()];
    const request = { sourceId: b, verificationNote: 'تحقق من الهوية' };
    expect((await tech('POST', `/customers/${a}/merge`, request)).status).toBe(403);
    expect((await (await as('SALES'))('POST', `/customers/${a}/merge`, request)).status).toBe(403);
    expect((await (await as('ACCOUNTANT'))('GET', '/customers')).status).toBe(403);
    const boss = await as('ADMIN');
    expect((await boss('POST', `/customers/${a}/merge`, { sourceId: b })).status).toBe(400);
    expect((await boss('POST', `/customers/${a}/merge`, request)).status).toBe(200);
  });
});
