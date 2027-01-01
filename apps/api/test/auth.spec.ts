import 'dotenv/config';
import 'reflect-metadata';
import { randomInt, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { normalizePhone, permissionsOf } from '@phoneshop/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService, hashPassword } from '../src/auth/auth.service';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { seed } from '../src/seed-data';
import { UsersService } from '../src/users/users.service';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let app: INestApplication, url: string, prisma: PrismaService, auth: AuthService, users: UsersService;
const PASS = 'Passw0rd!';

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  url = (await app.getUrl()).replace('[::1]', 'localhost');
  prisma = app.get(PrismaService); auth = app.get(AuthService); users = app.get(UsersService);
  await seed(prisma);
});
afterAll(() => app.close());

async function makeUser(role: string, extra: object = {}) {
  const phone = `+9677${randomInt(10_000_000, 99_999_999)}`;
  const { id } = await prisma.role.findUniqueOrThrow({ where: { code: role } });
  const user = await prisma.user.create({ data: { fullName: role, phoneNormalized: phone,
    passwordHash: await hashPassword(PASS), roles: { create: { roleId: id } }, ...extra } });
  return { ...user, phone };
}
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: object) =>
  fetch(url + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const signIn = (phone: string, pass = PASS) => auth.login(phone, pass, 'MOBILE');

describe('matrix and phone', () => {
  it('follows the approved matrix', () => {
    expect(permissionsOf('SALES')).not.toContain('cost.view');
    expect(permissionsOf('SALES_TECHNICIAN')).not.toContain('reports.financial');
    expect(permissionsOf('TECHNICIAN')).not.toContain('sales.manage');
    expect(permissionsOf('ACCOUNTANT')).not.toContain('products.manage');
  });
  it('normalizes phones (SRS 14.1)', () => {
    for (const p of ['771234567', '0771234567', '967771234567', '00967 771-234-567', '٧٧١٢٣٤٥٦٧'])
      expect(normalizePhone(p)).toBe('+967771234567');
    expect(normalizePhone('abc')).toBeNull();
  });
});

describe('login and refresh (SRS 15.1)', () => {
  it('locks after 5 failures, even for the right password', async () => {
    const u = await makeUser('SALES');
    for (let i = 0; i < 5; i++) await expect(signIn(u.phone, 'wrong-pass')).rejects.toMatchObject({ code: 'LOGIN_FAILED' });
    await expect(signIn(u.phone)).rejects.toMatchObject({ code: 'LOGIN_FAILED' });
    await prisma.user.update({ where: { id: u.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    await expect(signIn(u.phone)).resolves.toHaveProperty('accessToken');
  });

  it('rotates without extending, and reuse revokes the family', async () => {
    const first = await signIn((await makeUser('SALES')).phone);
    const second = await auth.refresh(first.refreshToken, 'MOBILE');
    expect(second.expiresAt).toEqual(first.expiresAt);
    await expect(auth.refresh(first.refreshToken, 'MOBILE')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(auth.refresh(second.refreshToken, 'MOBILE')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect((await call('GET', '/auth/me', bearer(second.accessToken))).status).toBe(401);
  });

  it('treats two concurrent refreshes as reuse', async () => {
    const t = await signIn((await makeUser('SALES')).phone);
    const r = await Promise.allSettled([auth.refresh(t.refreshToken, 'MOBILE'), auth.refresh(t.refreshToken, 'MOBILE')]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.authSession.count({ where: { familyId: t.familyId, revokedAt: null } })).toBe(0);
  });

  it('uses secure cookies and requires CSRF on the web', async () => {
    const u = await makeUser('ADMIN');
    const body = { phone: u.phone, password: PASS, clientType: 'WEB' };
    expect((await call('POST', '/auth/login', {}, body)).status).toBe(403);
    const res = await call('POST', '/auth/login', { 'x-client-type': 'WEB' }, body);
    const set = res.headers.getSetCookie();
    expect(await res.json()).toEqual({ ok: true });
    expect(set.find((c) => c.startsWith('refresh_token='))).toMatch(/HttpOnly; Secure; SameSite=Strict/);
    const cookie = set.map((c) => c.split(';')[0]).join('; ');
    const csrf = /csrf_token=([^;]+)/.exec(cookie)![1];
    expect((await call('POST', '/auth/refresh', { cookie }, {})).status).toBe(403);
    expect((await call('POST', '/auth/logout', { cookie })).status).toBe(403);
    expect((await call('POST', '/auth/logout', { cookie, 'x-csrf-token': csrf })).status).toBe(204);
  });
});

describe('RBAC and employees (SRS 3.2, 3.4)', () => {
  it('rejects anonymous and unauthorized callers', async () => {
    expect((await call('GET', '/users')).status).toBe(401);
    const sales = await signIn((await makeUser('SALES')).phone);
    expect((await call('GET', '/users', bearer(sales.accessToken))).status).toBe(403);
  });

  it('forces the temporary password to be changed', async () => {
    const t = await signIn((await makeUser('ADMIN', { mustChangePassword: true })).phone);
    expect((await call('GET', '/users', bearer(t.accessToken))).status).toBe(403);
    expect(await (await call('GET', '/auth/me', bearer(t.accessToken))).json()).toMatchObject({ mustChangePassword: true });
    expect((await call('POST', '/auth/change-password', bearer(t.accessToken), { currentPassword: PASS, newPassword: 'NewPassw0rd' })).status).toBe(204);
    expect((await call('GET', '/users', bearer(t.accessToken))).status).toBe(200);
  });

  it('creates an employee once, and disabling ends the session', async () => {
    const admin = await signIn((await makeUser('ADMIN')).phone);
    const branch = await prisma.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
    const body = { fullName: 'New Tech', phone: `7${randomInt(10_000_000, 99_999_999)}`, roles: ['TECHNICIAN'], branchId: branch.id, temporaryPassword: PASS };
    const headers = { ...bearer(admin.accessToken), 'idempotency-key': randomUUID() };
    const [a, b] = await Promise.all([1, 2].map(async () => (await call('POST', '/users', headers, body)).json()));
    expect(a.id).toBe(b.id);
    const taken = await call('POST', '/users', { ...headers, 'idempotency-key': randomUUID() }, body);
    expect(taken.status).toBe(409);

    const tech = await signIn(body.phone);
    expect((await call('PATCH', `/users/${a.id}/active`, bearer(admin.accessToken), { isActive: false })).status).toBe(204);
    expect((await call('GET', '/auth/me', bearer(tech.accessToken))).status).toBe(401);
    expect(await prisma.user.count({ where: { id: a.id } })).toBe(1);
  });

  it('keeps one active admin, even under concurrency', async () => {
    const [a, b] = [await makeUser('ADMIN'), await makeUser('ADMIN')];
    await prisma.user.updateMany({ where: { id: { notIn: [a.id, b.id] }, roles: { some: { role: { code: 'ADMIN' } } } }, data: { isActive: false } });
    const r = await Promise.allSettled([users.setActive(a.id, b.id, false), users.setRoles(b.id, a.id, ['SALES'])]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.user.count({ where: { isActive: true, roles: { some: { role: { code: 'ADMIN' } } } } })).toBe(1);
  });
});
