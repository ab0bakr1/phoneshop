import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client';
import type { Tx } from './transaction';

const SECRET = /password|tokenhash|refreshtoken|accesstoken|codehash|^otp$|secret/i;

export function redact(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  const v = value as { toJSON?: () => unknown };
  if (typeof v.toJSON === 'function') return redact(v.toJSON());
  if (Array.isArray(value)) return value.map(redact);
  return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, SECRET.test(k) ? '[REDACTED]' : redact(x)]));
}

export interface AuditEntry {
  userId: string | null; action: string; entityType: string; entityId: string; before?: object; after?: object;
}

@Injectable()
export class AuditService {
  /** SRS 13.3. Takes `tx` so the log commits with the operation, or not at all. */
  async record(tx: Tx, entry: AuditEntry): Promise<void> {
    const { before, after, ...rest } = entry;
    await tx.auditLog.create({ data: {
      ...rest,
      beforeData: before ? (redact(before) as Prisma.InputJsonValue) : undefined,
      afterData: after ? (redact(after) as Prisma.InputJsonValue) : undefined,
    } });
  }
}
