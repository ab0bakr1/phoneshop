import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { AuditService } from '../src/common/audit.service';
import { IdempotencyService } from '../src/common/idempotency.service';
import { inTransaction, lockRows } from '../src/common/transaction';
import { PrismaService } from '../src/prisma/prisma.service';

const prisma = new PrismaService();
const idem = new IdempotencyService(prisma);
const audit = new AuditService();
afterAll(() => prisma.$disconnect());

const request = (payload: unknown = { amount: '10' }) => ({ actorKey: 'system', scope: 'test', key: randomUUID(), payload });
const entry = (entityId: string) => ({ userId: null, action: 'TEST', entityType: 'Test', entityId });
const logs = (entityId: string) => prisma.auditLog.findMany({ where: { entityId } });

describe('idempotency (SRS 14.5)', () => {
  it('runs 10 concurrent requests once and returns the same response', async () => {
    const req = request();
    const entityId = randomUUID();
    const results = await Promise.all(Array.from({ length: 10 }, () => idem.run(req, async (tx) => {
      await audit.record(tx, entry(entityId));
      await new Promise((r) => setTimeout(r, 50));
      return { entityId };
    })));
    expect(results.every((r) => r.entityId === entityId)).toBe(true);
    expect(await logs(entityId)).toHaveLength(1);
  });

  it('rejects the same key with a different payload', async () => {
    const req = request();
    await idem.run(req, async () => 1);
    await expect(idem.run({ ...req, payload: { amount: '11' } }, async () => 2))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('rolls back key and audit log when the work fails, then allows a retry', async () => {
    const req = request();
    const entityId = randomUUID();
    await expect(idem.run(req, async (tx) => {
      await audit.record(tx, entry(entityId));
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await logs(entityId)).toHaveLength(0);
    expect(await idem.run(req, async () => 'ok')).toBe('ok');
  });

  it('rejects a missing key', async () => {
    await expect(idem.run({ ...request(), key: '' }, async () => 1)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_INVALID' });
  });
});

describe('transactions (SRS 14.11)', () => {
  it('recovers from a real deadlock by retrying', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    for (const id of [a, b]) {
      await prisma.idempotencyKey.create({ data: { id, actorKey: 'lock', scope: 'lock', key: id, requestHash: 'x', expiresAt: new Date(Date.now() + 60000) } });
    }
    const bump = (first: string, second: string) => inTransaction(prisma, async (tx) => {
      await tx.idempotencyKey.update({ where: { id: first }, data: { requestHash: first } });
      await new Promise((r) => setTimeout(r, 200));
      await tx.idempotencyKey.update({ where: { id: second }, data: { requestHash: first } });
      return true;
    });
    expect(await Promise.all([bump(a, b), bump(b, a)])).toEqual([true, true]);
  });
});

describe('row locks (SRS 14.11)', () => {
  it('makes a second transaction wait for the first', async () => {
    const id = randomUUID();
    await prisma.idempotencyKey.create({ data: { id, actorKey: 'lock', scope: 'row', key: id, requestHash: '0', expiresAt: new Date(Date.now() + 60000) } });
    const addOne = () => inTransaction(prisma, async (tx) => {
      await lockRows(tx, 'idempotency_keys', [id]);
      const row = await tx.idempotencyKey.findUniqueOrThrow({ where: { id } });
      await new Promise((r) => setTimeout(r, 50));
      await tx.idempotencyKey.update({ where: { id }, data: { requestHash: String(Number(row.requestHash) + 1) } });
    });
    await Promise.all(Array.from({ length: 5 }, addOne));
    expect((await prisma.idempotencyKey.findUniqueOrThrow({ where: { id } })).requestHash).toBe('5');
  });
});

describe('audit log (SRS 13.3)', () => {
  it('redacts secrets', async () => {
    const entityId = randomUUID();
    await inTransaction(prisma, (tx) => audit.record(tx, { ...entry(entityId), after: { name: 'a', passwordHash: 'h', nested: [{ codeHash: 'c' }] } }));
    expect((await logs(entityId))[0].afterData).toEqual({ name: 'a', passwordHash: '[REDACTED]', nested: [{ codeHash: '[REDACTED]' }] });
  });

  it('cannot be updated, deleted or truncated', async () => {
    const entityId = randomUUID();
    await inTransaction(prisma, (tx) => audit.record(tx, entry(entityId)));
    await expect(prisma.auditLog.updateMany({ where: { entityId }, data: { action: 'X' } })).rejects.toThrow(/append-only|permission denied/);
    await expect(prisma.auditLog.deleteMany({ where: { entityId } })).rejects.toThrow(/append-only|permission denied/);
    await expect(prisma.$executeRawUnsafe('TRUNCATE "audit_logs"')).rejects.toThrow(/append-only|permission denied/);
    expect(await logs(entityId)).toHaveLength(1);
  });
});
