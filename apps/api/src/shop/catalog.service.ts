import { Inject, Injectable } from '@nestjs/common';
import { CurrencyCode, roundMoney, toYER } from '@phoneshop/shared';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import type { Tx } from '../common/transaction';
import { ExchangeRatesService } from '../currencies/exchange-rates.service';
import { FILE_STORAGE, FileStorage } from '../files/storage';
import { MAX_FILE_BYTES, sniff } from '../files/attachments.service';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';

/** Spare parts are consumed by repairs and are not offered online. */
export const ONLINE_TYPES = ['PHONE', 'ACCESSORY'];

@Injectable()
export class ShopCatalogService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(ExchangeRatesService) private readonly rates: ExchangeRatesService,
              @Inject(SettingsService) private readonly settings: SettingsService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(FILE_STORAGE) private readonly storage: FileStorage) {}

  /** The price an online order charges: always rials (SRS 4.1). */
  async priceYER(tx: Tx, price: Prisma.Decimal, currency: string) {
    if (currency === 'YER') return price;
    const yer = toYER(price.toFixed(), currency as CurrencyCode, await this.rates.rateAt(currency as CurrencyCode, undefined, tx));
    return new Prisma.Decimal(roundMoney(yer.toFixed(), 'YER').toFixed());
  }

  /** Public: no cost and no stock figures, only whether it can be ordered (SRS 6.3). */
  async products(q: string | undefined, page: number, id?: string) {
    const rows = await this.prisma.product.findMany({
      where: { id, isActive: true, productType: { in: ONLINE_TYPES }, variants: { some: { isActive: true } },
        ...(q && { name: { contains: q, mode: 'insensitive' as const } }) },
      include: { brand: true, category: true, variants: { where: { isActive: true }, orderBy: { sku: 'asc' } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * 24, take: 24 });
    const variantIds = rows.flatMap((p) => p.variants.map((v) => v.id));
    const { id: branchId } = await this.prisma.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
    const stock = await this.prisma.inventory.findMany({ where: { branchId, variantId: { in: variantIds } } });
    const units = await this.prisma.productUnit.groupBy({ by: ['variantId'], _count: true,
      where: { branchId, variantId: { in: variantIds }, status: 'AVAILABLE' } });
    const images = await this.prisma.productImage.findMany({ where: { productId: { in: rows.map((p) => p.id) } },
      orderBy: { createdAt: 'asc' }, select: { id: true, productId: true } });
    const price = async (v: (typeof rows)[number]['variants'][number]) => {
      try { return (await this.priceYER(this.prisma, v.salePrice, v.currencyCode)).toFixed(); }
      catch (e) { if (e instanceof DomainError) return null; throw e; } // no rate approved yet
    };
    return Promise.all(rows.map(async (p) => ({
      id: p.id, name: p.name, brand: p.brand?.name ?? null, category: p.category.name,
      images: images.filter((i) => i.productId === p.id).map((i) => i.id),
      variants: await Promise.all(p.variants.map(async (v) => ({ id: v.id, condition: v.condition, color: v.color,
        storage: v.storage, priceYER: await price(v),
        available: v.stockType === 'SERIALIZED' ? units.some((u) => u.variantId === v.id)
          : stock.some((s) => s.variantId === v.id && s.quantity.gt(s.reservedQuantity)) }))),
    })));
  }

  async product(id: string) {
    const [p] = await this.products(undefined, 1, id);
    if (!p) throw new DomainError('NOT_FOUND', 404);
    return p;
  }

  async services() {
    const rows = await this.prisma.service.findMany({ where: { isActive: true }, orderBy: { code: 'asc' } });
    return rows.map((s) => ({ id: s.id, nameAr: s.nameAr, nameEn: s.nameEn, description: s.description,
      serviceType: s.serviceType, price: s.price.toFixed(), currencyCode: s.currencyCode }));
  }

  /** SRS 6.1: the fee is shown before the customer confirms. */
  async checkoutInfo() {
    return { taxRatePercent: await this.settings.get('tax.ratePercent'), deliveryFeeYER: await this.settings.get('delivery.feeYER') };
  }

  async addImage(userId: string, productId: string, data: Buffer) {
    if (data.length > MAX_FILE_BYTES) throw new DomainError('FILE_TOO_LARGE', 413);
    const mimeType = sniff(data);
    if (!mimeType?.startsWith('image/')) throw new DomainError('FILE_TYPE', 415);
    if (!(await this.prisma.product.findUnique({ where: { id: productId } }))) throw new DomainError('NOT_FOUND', 404);
    const storageKey = randomUUID();
    await this.storage.put(storageKey, data, mimeType);
    const row = await this.prisma.productImage.create({ data: { productId, storageKey, mimeType, createdBy: userId } });
    await this.audit.record(this.prisma, { userId, action: 'product.image.add', entityType: 'product', entityId: productId, after: { imageId: row.id } });
    return { id: row.id };
  }

  async removeImage(userId: string, id: string) {
    const row = await this.prisma.productImage.findUnique({ where: { id } });
    if (!row) throw new DomainError('NOT_FOUND', 404);
    await this.prisma.productImage.delete({ where: { id } });
    await this.storage.discard(row.storageKey);
    await this.audit.record(this.prisma, { userId, action: 'product.image.remove', entityType: 'product', entityId: row.productId, before: { imageId: id } });
  }

  async image(id: string) {
    const row = await this.prisma.productImage.findUnique({ where: { id } });
    if (!row) throw new DomainError('NOT_FOUND', 404);
    return { mimeType: row.mimeType, data: await this.storage.get(row.storageKey) };
  }
}
