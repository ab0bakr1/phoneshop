import 'dotenv/config';
import 'reflect-metadata';
import { INestApplication, RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { preflight } from '../src/common/preflight';
import { PrismaService } from '../src/prisma/prisma.service';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret';

let app: INestApplication, url: string;
beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  url = (await app.getUrl()).replace('[::1]', 'localhost');
});
afterAll(() => app.close());

const post = (path: string, body: object = {}) =>
  fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('HTTP hardening (SRS 15.1, 17.10)', () => {
  it('sends security headers and reports database health', async () => {
    const res = await fetch(`${url}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it.each([['/auth/login', 30], ['/shop/register', 10]])('limits %s per address', async (path, max) => {
    for (let i = 0; i < max; i++) expect((await post(path)).status).not.toBe(429);
    const blocked = await post(path);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await blocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('refuses a short secret, and in production an owner role', async () => {
    const prisma = app.get(PrismaService);
    await expect(preflight(prisma, { JWT_SECRET: 'short' })).rejects.toThrow('JWT_SECRET');
    const [{ owns }] = await prisma.$queryRaw<{ owns: boolean }[]>`
      SELECT pg_has_role(current_user, tableowner::text, 'MEMBER') AS owns FROM pg_tables WHERE tablename = 'audit_logs'`;
    const production = preflight(prisma, { JWT_SECRET: 'x'.repeat(32), NODE_ENV: 'production', FILES_DRIVER: 's3' });
    if (owns) await expect(production).rejects.toThrow('does not own');
    else await expect(production).resolves.toBeUndefined();
  });
});

describe('deny by default (SRS 3.4, 17.10)', () => {
  it('only the listed routes are public, and every other route declares who may call it', async () => {
    // The module's own list, so a new controller cannot be forgotten here.
    const controllers = Reflect.getMetadata('controllers', AppModule) as { name: string; prototype: object }[];
    const open: string[] = [], undeclared: string[] = [];
    for (const cls of controllers) {
        for (const name of Object.getOwnPropertyNames(cls.prototype)) {
          const handler = (cls.prototype as Record<string, object>)[name];
          if (name === 'constructor' || Reflect.getMetadata('method', handler) === undefined) continue;
          const meta = (k: string) => Reflect.getMetadata(k, handler) ?? Reflect.getMetadata(k, cls);
          const route = `${RequestMethod[Reflect.getMetadata('method', handler)]} ${cls.name}.${name}`;
          if (meta('public')) open.push(route);
          else if (!meta('permissions') && !meta('anyPermissions')) undeclared.push(route);
        }
    }
    expect(controllers.length).toBeGreaterThan(20);
    expect(undeclared).toEqual([]);
    expect(open.sort()).toEqual([
      'GET HealthController.check', 'GET ShopPublicController.image', 'GET ShopPublicController.info',
      'GET ShopPublicController.product', 'GET ShopPublicController.products', 'GET ShopPublicController.services',
      'POST AuthController.login', 'POST AuthController.refresh', 'POST ShopPublicController.register',
    ]);
  });
});
