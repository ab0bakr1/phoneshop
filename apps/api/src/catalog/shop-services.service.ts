import { Inject, Injectable } from '@nestjs/common';
import { normalizeCode, ServiceType } from '@phoneshop/shared';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { inTransaction, lockRows, Tx } from '../common/transaction';
import { PrismaService } from '../prisma/prisma.service';
import { isUniqueViolation, nextEffectiveAt, PriceInput, validPrice } from './price';

export interface NewService extends PriceInput {
  code: string; nameAr: string; nameEn: string; description?: string | null; serviceType: ServiceType;
}
export interface ServiceChanges { nameAr?: string; nameEn?: string; description?: string | null; isActive?: boolean }

/** The shop's repair and software services (SRS 5.4). They are never sold through SALES. */
@Injectable()
export class ShopServicesService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(IdempotencyService) private readonly idempotency: IdempotencyService) {}

  async list() {
    const rows = await this.prisma.service.findMany({ orderBy: { code: 'asc' } });
    return rows.map((s) => ({ ...s, price: s.price.toFixed() }));
  }

  async create(actorId: string, key: string, input: NewService) {
    const code = normalizeCode(input.code);
    if (!code) throw new DomainError('VALIDATION_FAILED', 400, { key: 'code' });
    const data = { code, nameAr: input.nameAr, nameEn: input.nameEn, description: input.description || null,
      serviceType: input.serviceType, ...validPrice(input) };
    try {
      return await this.idempotency.run({ actorKey: `user:${actorId}`, scope: 'service.create', key, payload: data }, async (tx) => {
        const row = await tx.service.create({ data });
        await tx.servicePriceHistory.create({ data: { serviceId: row.id, newPrice: data.price, newCurrencyCode: data.currencyCode,
          effectiveAt: await nextEffectiveAt(tx), changedBy: actorId } });
        await this.audit.record(tx, { userId: actorId, action: 'SERVICE_CREATE', entityType: 'Service', entityId: row.id, after: data });
        return { id: row.id };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('SERVICE_CODE_TAKEN', 409);
      throw e;
    }
  }

  async update(actorId: string, id: string, changes: ServiceChanges) {
    await inTransaction(this.prisma, async (tx) => {
      const before = await this.lock(tx, id);
      const after = await tx.service.update({ where: { id }, data: { nameAr: changes.nameAr, nameEn: changes.nameEn,
        isActive: changes.isActive, description: changes.description === undefined ? undefined : changes.description || null } });
      const pick = ({ nameAr, nameEn, description, isActive }: typeof after) => ({ nameAr, nameEn, description, isActive });
      await this.audit.record(tx, { userId: actorId, action: 'SERVICE_UPDATE', entityType: 'Service', entityId: id,
        before: pick(before), after: pick(after) });
    });
  }

  setPrice(actorId: string, key: string, id: string, input: PriceInput) {
    const next = validPrice(input);
    return this.idempotency.run({ actorKey: `user:${actorId}`, scope: `service.price:${id}`, key, payload: next }, async (tx) => {
      const before = await this.lock(tx, id);
      const old = { price: before.price.toFixed(), currencyCode: before.currencyCode };
      if (old.price === next.price && old.currencyCode === next.currencyCode) return { changed: false };
      const last = await tx.servicePriceHistory.findFirst({ where: { serviceId: id }, orderBy: { effectiveAt: 'desc' } });
      await tx.service.update({ where: { id }, data: next });
      await tx.servicePriceHistory.create({ data: { serviceId: id, oldPrice: old.price, oldCurrencyCode: old.currencyCode,
        newPrice: next.price, newCurrencyCode: next.currencyCode,
        effectiveAt: await nextEffectiveAt(tx, last?.effectiveAt), changedBy: actorId } });
      await this.audit.record(tx, { userId: actorId, action: 'SERVICE_PRICE', entityType: 'Service', entityId: id,
        before: old, after: next });
      return { changed: true };
    });
  }

  async priceHistory(serviceId: string, page: number) {
    const rows = await this.prisma.servicePriceHistory.findMany({ where: { serviceId }, orderBy: { effectiveAt: 'desc' },
      include: { changer: { select: { fullName: true } } }, skip: (page - 1) * 50, take: 50 });
    return rows.map((r) => ({ id: r.id, oldPrice: r.oldPrice?.toFixed() ?? null, oldCurrencyCode: r.oldCurrencyCode,
      newPrice: r.newPrice.toFixed(), newCurrencyCode: r.newCurrencyCode, effectiveAt: r.effectiveAt, changedBy: r.changer.fullName }));
  }

  private async lock(tx: Tx, id: string) {
    if (!(await lockRows(tx, 'services', [id])).length) throw new DomainError('NOT_FOUND', 404);
    return tx.service.findUniqueOrThrow({ where: { id } });
  }
}
