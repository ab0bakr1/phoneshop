import { Inject, Injectable } from '@nestjs/common';
import { isUniqueViolation } from '../catalog/price';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { inTransaction } from '../common/transaction';
import { PrismaService } from '../prisma/prisma.service';

export interface SupplierInput { name: string; phone?: string | null }

@Injectable()
export class SuppliersService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService) {}

  private async unique<T>(work: Promise<T>): Promise<T> {
    try { return await work; } catch (e) { if (isUniqueViolation(e)) throw new DomainError('NAME_TAKEN', 409); throw e; }
  }

  list() { return this.prisma.supplier.findMany({ orderBy: [{ name: 'asc' }, { id: 'asc' }] }); }

  create(userId: string, key: string, input: SupplierInput) {
    return this.unique(this.idem.run({ actorKey: userId, scope: 'supplier.create', key, payload: input }, async (tx) => {
      const row = await tx.supplier.create({ data: input });
      await this.audit.record(tx, { userId, action: 'supplier.create', entityType: 'supplier', entityId: row.id, after: input });
      return { id: row.id };
    }));
  }

  update(userId: string, id: string, input: Partial<SupplierInput> & { isActive?: boolean }) {
    return this.unique(inTransaction(this.prisma, async (tx) => {
      const before = await tx.supplier.findUnique({ where: { id } });
      if (!before) throw new DomainError('NOT_FOUND', 404);
      await tx.supplier.update({ where: { id }, data: input });
      await this.audit.record(tx, { userId, action: 'supplier.update', entityType: 'supplier', entityId: id,
        before: { name: before.name, phone: before.phone, isActive: before.isActive }, after: input });
    }));
  }
}
