import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { CURRENCY_DECIMALS, parseRate, parseSetting } from '@phoneshop/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { hashPassword } from '../src/auth/auth.service';
import { ExchangeRatesService } from '../src/currencies/exchange-rates.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { seed } from '../src/seed-data';
import { SettingsService } from '../src/settings/settings.service';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let app: INestApplication, url: string, prisma: PrismaService, rates: ExchangeRatesService, settings: SettingsService, admin: string;
const PASS = 'Passw0rd!';

async function makeUser(role: string) {
  const phone = `+9677${randomInt(10_000_000, 99_999_999)}`;
  const { id: roleId } = await prisma.role.findUniqueOrThrow({ where: { code: role } });
  const user = await prisma.user.create({ data: { fullName: role, phoneNormalized: phone,
    passwordHash: await hashPassword(PASS), roles: { create: { roleId } } } });
  return { id: user.id, phone };
}
/** Mobile login: a bearer token, so no CSRF header is needed. */
async function signIn(role: string) {
  const { phone } = await makeUser(role);
  const res = await fetch(`${url}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-client-type': 'MOBILE' },
    body: JSON.stringify({ phone, password: PASS, clientType: 'MOBILE' }) });
  expect(res.status).toBe(200);
  const token = (await res.json()).accessToken as string;
  return (method: string, path: string, body?: object) => fetch(url + path, { method, body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() } });
}

const approve = (rate: string, confirmLargeChange?: boolean, key: string = randomUUID()) =>
  rates.approve(admin, key, { fromCurrency: 'USD', rate, confirmLargeChange });
const countRates = () => prisma.exchangeRate.count();

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  url = (await app.getUrl()).replace('[::1]', 'localhost');
  prisma = app.get(PrismaService); rates = app.get(ExchangeRatesService); settings = app.get(SettingsService);
  await seed(prisma);
  admin = (await makeUser('ADMIN')).id;
  await prisma.systemSetting.deleteMany();
});
afterAll(() => app.close());

describe('exchange rates (SRS 4.1)', () => {
  it('seeds the same currencies the money code uses', async () => {
    const rows = await prisma.currency.findMany();
    expect(Object.fromEntries(rows.map((c) => [c.code, c.decimalPlaces]))).toEqual(CURRENCY_DECIMALS);
  });

  it('accepts Arabic digits and rejects values that do not fit DECIMAL(18,6)', () => {
    expect(parseRate('٥٣٥٫٥')).toBe('535.5');
    for (const bad of ['0', '-1', '1e3', '1,5', '1.1234567', '1234567890123', '']) expect(parseRate(bad)).toBeNull();
  });

  it('keeps an earlier snapshot and finds the rate in force at any time', async () => {
    const first = await approve('500', true);
    const before = await rates.snapshot('10.25', 'USD');
    const second = await approve('540');
    const t1 = new Date(first.effectiveAt), t2 = new Date(second.effectiveAt);

    expect(before).toEqual({ currencyCode: 'USD', amount: '10.25', exchangeRate: '500', amountYER: '5125' });
    expect(await rates.rateAt('USD', t1)).toBe('500');
    expect(await rates.rateAt('USD', new Date(t2.getTime() - 1))).toBe('500');
    expect(await rates.rateAt('USD', t2)).toBe('540');
    expect(await rates.rateAt('YER', new Date(0))).toBe('1');
    await expect(rates.rateAt('USD', new Date(0))).rejects.toMatchObject({ code: 'EXCHANGE_RATE_MISSING' });
  });

  it('asks for confirmation only above 10%', async () => {
    await approve('500', true);
    await approve('550'); // exactly 10%
    const n = await countRates();
    await expect(approve('605.000001')).rejects.toMatchObject({ code: 'EXCHANGE_RATE_LARGE_CHANGE', details: { previousRate: '550' } });
    await expect(approve('494.999999')).rejects.toMatchObject({ code: 'EXCHANGE_RATE_LARGE_CHANGE' });
    expect(await countRates()).toBe(n);
    await expect(approve('5500', true)).resolves.toMatchObject({ rate: '5500' });
  });

  it('does not allow history to be changed or deleted', async () => {
    const { id } = await approve('500', true);
    await expect(prisma.exchangeRate.update({ where: { id }, data: { rate: '1' } })).rejects.toThrow(/append-only/);
    await expect(prisma.exchangeRate.delete({ where: { id } })).rejects.toThrow(/append-only/);
  });

  it('stores a resent request once, with one audit entry', async () => {
    await approve('500', true);
    const key = randomUUID(), n = await countRates();
    const [a, b] = await Promise.all([approve('510', false, key), approve('510', false, key)]);
    expect(a).toEqual(b);
    expect(await countRates()).toBe(n + 1);
    expect(await prisma.auditLog.count({ where: { entityId: a.id } })).toBe(1);
    await expect(approve('511', false, key)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('compares concurrent approvals one after the other', async () => {
    await approve('500', true);
    // Each is within 10% of 500, but they are about 19% apart: only one can pass.
    const r = await Promise.allSettled([approve('549'), approve('451')]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('settings (SRS 5.3, 6.1, 6.3, 11.1)', () => {
  it('returns the approved defaults', async () => {
    expect(Object.fromEntries((await settings.list()).map((s) => [s.key, s.value]))).toEqual({
      'tax.ratePercent': '0', 'delivery.feeYER': '0', 'reservation.ttlHours': '24', 'returns.windowDays': '0',
      'warranty.productDays': '0', 'warranty.repairDays': '0', 'warranty.repairTerms': '', 'warranty.repairExclusions': '',
      'warranty.productTerms': '', 'warranty.productExclusions': '' });
  });

  it('validates each key', () => {
    expect(parseSetting('tax.ratePercent', '5.50')).toBe('5.5');
    expect(parseSetting('tax.ratePercent', '100.01')).toBeNull();
    expect(parseSetting('delivery.feeYER', '10.5')).toBeNull();
    expect(parseSetting('reservation.ttlHours', '0')).toBeNull();
    expect(parseSetting('warranty.productDays', '٣٠')).toBe('30');
  });

  it('saves all or nothing, and logs only real changes with old and new values', async () => {
    await expect(settings.update(admin, { 'tax.ratePercent': '5', 'reservation.ttlHours': '0' }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await settings.get('tax.ratePercent')).toBe('0');

    await settings.update(admin, { 'tax.ratePercent': '5' });
    await settings.update(admin, { 'tax.ratePercent': '5.00' });
    const { id } = await prisma.systemSetting.findUniqueOrThrow({ where: { key: 'tax.ratePercent' } });
    const logs = await prisma.auditLog.findMany({ where: { entityId: id, userId: admin } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ beforeData: { value: '0' }, afterData: { value: '5' } });
  });
});

describe('access (SRS 3.4)', () => {
  it('lets staff read the current rate, and only the admin manage rates and settings', async () => {
    const boss = await signIn('ADMIN');
    for (const role of ['ACCOUNTANT', 'SALES', 'TECHNICIAN', 'SALES_TECHNICIAN']) {
      const call = await signIn(role);
      expect((await call('GET', '/exchange-rates/current')).status).toBe(200);
      expect((await call('GET', '/exchange-rates')).status).toBe(403);
      expect((await call('POST', '/exchange-rates', { fromCurrency: 'USD', rate: '500' })).status).toBe(403);
      expect((await call('GET', '/settings')).status).toBe(403);
      expect((await call('PUT', '/settings', { 'tax.ratePercent': '1' })).status).toBe(403);
    }
    expect((await fetch(`${url}/exchange-rates/current`)).status).toBe(401);
    expect((await boss('GET', '/exchange-rates')).status).toBe(200);
    expect((await boss('PUT', '/settings', { 'delivery.feeYER': '1000' })).status).toBe(204);
  });

  it('rejects a client-chosen effective time, another currency and an unknown setting', async () => {
    const boss = await signIn('ADMIN');
    const n = await countRates();
    expect((await boss('POST', '/exchange-rates', { fromCurrency: 'USD', rate: '500', effectiveAt: '2020-01-01T00:00:00Z' })).status).toBe(400);
    expect((await boss('POST', '/exchange-rates', { fromCurrency: 'YER', rate: '1' })).status).toBe(400);
    expect((await boss('PUT', '/settings', { 'unknown.key': '1' })).status).toBe(400);
    expect(await countRates()).toBe(n);
  });
});
