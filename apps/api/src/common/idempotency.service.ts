import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { DomainError } from './errors';
import { inTransaction, Tx } from './transaction';

/** Sorted keys, so field order does not change the hash. */
export function canonical(value: unknown): string {
  if (value !== null && typeof value === 'object') {
    const v = value as { toJSON?: () => unknown };
    if (typeof v.toJSON === 'function') return canonical(v.toJSON());
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    return `{${Object.entries(value).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export interface IdempotentRequest { actorKey: string; scope: string; key: string; payload: unknown; ttlHours?: number }

@Injectable()
export class IdempotencyService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /**
   * SRS 6.2, 14.5. The key and the work commit or roll back together.
   * A concurrent insert of the same key waits for the first transaction to finish.
   * `scope` must include the target id, e.g. "purchase.receive:<purchaseId>".
   */
  async run<T>(request: IdempotentRequest, work: (tx: Tx) => Promise<T>): Promise<T> {
    const { actorKey, scope, key, payload, ttlHours = 24 } = request;
    if (!key || key.length < 8 || key.length > 128) throw new DomainError('IDEMPOTENCY_KEY_INVALID', 400);
    const requestHash = createHash('sha256').update(canonical(payload)).digest('hex');
    const where = { actorKey_scope_key: { actorKey, scope, key } };

    return inTransaction(this.prisma, async (tx) => {
      await tx.idempotencyKey.deleteMany({ where: { actorKey, scope, key, expiresAt: { lt: new Date() } } });
      const id = randomUUID();
      const inserted = await tx.$executeRaw`
        INSERT INTO "idempotency_keys" ("id", "actorKey", "scope", "key", "requestHash", "expiresAt")
        VALUES (${id}::uuid, ${actorKey}, ${scope}, ${key}, ${requestHash}, now() + make_interval(hours => ${ttlHours}::int))
        ON CONFLICT ("actorKey", "scope", "key") DO NOTHING`;

      if (inserted === 0) {
        const saved = await tx.idempotencyKey.findUniqueOrThrow({ where });
        if (saved.requestHash !== requestHash) throw new DomainError('IDEMPOTENCY_KEY_REUSED', 409);
        return saved.response as T;
      }
      const response = JSON.parse(JSON.stringify((await work(tx)) ?? null));
      // A JSON null is not needed in the column: SQL NULL reads back as null.
      if (response !== null) await tx.idempotencyKey.update({ where, data: { response } });
      return response as T;
    });
  }
}
