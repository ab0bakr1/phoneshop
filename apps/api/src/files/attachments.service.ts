import { Inject, Injectable } from '@nestjs/common';
import type { Permission } from '@phoneshop/shared';
import { createHash, randomUUID } from 'node:crypto';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import type { Tx } from '../common/transaction';
import { PrismaService } from '../prisma/prisma.service';
import { FILE_STORAGE, FileStorage } from './storage';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const OWNER_TYPES = ['PAYMENT_PROOF', 'EXPENSE', 'DISBURSEMENT', 'REPAIR_TICKET', 'SOFTWARE_REQUEST', 'BUYBACK_REQUEST'] as const;
export type OwnerType = (typeof OWNER_TYPES)[number];
/** Access follows the owning record (SRS 13.2). Later units add their owner types here. */
const ACCESS: Record<OwnerType, { read: Permission; write: Permission }> = {
  PAYMENT_PROOF: { read: 'invoices.view', write: 'payments.record_cash' },
  EXPENSE: { read: 'expenses.manage', write: 'expenses.manage' },
  DISBURSEMENT: { read: 'disbursements.manage', write: 'disbursements.manage' },
  REPAIR_TICKET: { read: 'repairs.view', write: 'repairs.intake' },
  SOFTWARE_REQUEST: { read: 'repairs.view', write: 'repairs.intake' },
  BUYBACK_REQUEST: { read: 'buyback.manage', write: 'buyback.manage' }, // seller ID photo
};

/** The type is read from the content; the name and the declared type are not trusted. */
export function sniff(b: Buffer): string | null {
  if (b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

@Injectable()
export class AttachmentsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(FILE_STORAGE) private readonly storage: FileStorage) {}

  private allow(permissions: Set<string>, ownerType: OwnerType, mode: 'read' | 'write') {
    if (!permissions.has(ACCESS[ownerType][mode])) throw new DomainError('FORBIDDEN', 403);
  }

  /** For PAYMENT_PROOF the owner is the payment. */
  private async assertOwner(tx: Tx, ownerType: OwnerType, ownerId: string) {
    const found = ownerType === 'PAYMENT_PROOF' ? await tx.paymentProof.findUnique({ where: { paymentId: ownerId } })
      : ownerType === 'REPAIR_TICKET' ? await tx.repairTicket.findUnique({ where: { id: ownerId } })
      : ownerType === 'SOFTWARE_REQUEST' ? await tx.softwareRequest.findUnique({ where: { id: ownerId } })
      : ownerType === 'BUYBACK_REQUEST' ? await tx.buybackRequest.findUnique({ where: { id: ownerId } })
      : ownerType === 'EXPENSE' ? await tx.expense.findUnique({ where: { id: ownerId } })
      : await tx.disbursement.findUnique({ where: { id: ownerId } });
    if (!found) throw new DomainError('NOT_FOUND', 404);
  }

  async upload(userId: string, permissions: Set<string>, key: string, ownerType: OwnerType, ownerId: string, data: Buffer, name: string) {
    this.allow(permissions, ownerType, 'write');
    if (data.length > MAX_FILE_BYTES) throw new DomainError('FILE_TOO_LARGE', 413);
    const mimeType = sniff(data);
    if (!mimeType) throw new DomainError('FILE_TYPE', 415);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const fileName = name.replace(/[\p{Cc}/\\]/gu, '_').slice(-200) || 'file';
    // The file is written first: the transaction may only touch the database.
    const storageKey = randomUUID();
    await this.storage.put(storageKey, data, mimeType);
    let kept = false;
    try {
      const result = await this.idem.run({ actorKey: userId, scope: `attachment:${ownerType}:${ownerId}`, key, payload: { sha256, fileName } },
        async (tx) => {
          await this.assertOwner(tx, ownerType, ownerId);
          const row = await tx.attachment.create({ data: { ownerType, ownerId, storageKey, fileName, mimeType, sizeBytes: data.length, sha256, uploadedBy: userId } });
          if (ownerType === 'PAYMENT_PROOF') {
            const { count } = await tx.paymentProof.updateMany({ where: { paymentId: ownerId, proofFile: null }, data: { proofFile: row.id } });
            if (!count) throw new DomainError('FILE_EXISTS', 409);
          }
          await this.audit.record(tx, { userId, action: 'attachment.upload', entityType: 'attachment', entityId: row.id, after: { ownerType, ownerId, fileName, sha256 } });
          return { id: row.id, storageKey };
        });
      kept = result.storageKey === storageKey; // false on a replayed request
      return { id: result.id };
    } finally {
      if (!kept) await this.storage.discard(storageKey);
    }
  }

  async list(permissions: Set<string>, ownerType: OwnerType, ownerId: string) {
    this.allow(permissions, ownerType, 'read');
    return this.prisma.attachment.findMany({ where: { ownerType, ownerId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, fileName: true, mimeType: true, sizeBytes: true, createdAt: true } });
  }

  async content(permissions: Set<string>, id: string) {
    const row = await this.prisma.attachment.findUnique({ where: { id } });
    if (!row) throw new DomainError('NOT_FOUND', 404);
    this.allow(permissions, row.ownerType as OwnerType, 'read');
    return { ...row, data: await this.storage.get(row.storageKey) };
  }
}
