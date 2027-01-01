import { Inject, Injectable } from '@nestjs/common';
import { normalizeCode, ProductType, VariantCondition } from '@phoneshop/shared';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { inTransaction, lockRows, Tx } from '../common/transaction';
import { PrismaService } from '../prisma/prisma.service';
import { isUniqueViolation, nextEffectiveAt, PriceInput, validPrice } from './price';

export interface NewProduct { name: string; productType: ProductType; categoryId: string; brandId?: string | null }
export type ProductChanges = Partial<Omit<NewProduct, 'productType'> & { isActive: boolean }>;
export interface NewVariant extends PriceInput { sku: string; condition?: VariantCondition; color?: string | null; storage?: string | null }
export interface VariantChanges { color?: string | null; storage?: string | null; isActive?: boolean }

const DETAILS = { category: { select: { id: true, name: true } }, brand: { select: { id: true, name: true } },
  variants: { orderBy: { sku: 'asc' } } } as const;
const view = <T extends { nameSearch: string; variants: { salePrice: { toFixed(): string } }[] }>({ nameSearch: _, ...p }: T) =>
  ({ ...p, variants: p.variants.map((v) => ({ ...v, salePrice: v.salePrice.toFixed() })) });

@Injectable()
export class ProductsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(IdempotencyService) private readonly idempotency: IdempotencyService) {}

  categories() { return this.prisma.category.findMany({ orderBy: { name: 'asc' } }); }
  brands() { return this.prisma.brand.findMany({ orderBy: { name: 'asc' } }); }

  createCategory(actorId: string, key: string, input: { name: string; parentId?: string | null }) {
    return this.named(() => this.idempotency.run({ actorKey: `user:${actorId}`, scope: 'category.create', key, payload: input }, async (tx) => {
      if (input.parentId && !(await tx.category.findUnique({ where: { id: input.parentId } }))) this.invalid('parentId');
      const row = await tx.category.create({ data: { name: input.name, parentId: input.parentId ?? null } });
      await this.log(tx, actorId, 'CATEGORY_CREATE', 'Category', row.id, undefined, row);
      return { id: row.id };
    }));
  }

  createBrand(actorId: string, key: string, input: { name: string }) {
    return this.named(() => this.idempotency.run({ actorKey: `user:${actorId}`, scope: 'brand.create', key, payload: input }, async (tx) => {
      const row = await tx.brand.create({ data: { name: input.name } });
      await this.log(tx, actorId, 'BRAND_CREATE', 'Brand', row.id, undefined, row);
      return { id: row.id };
    }));
  }

  rename(actorId: string, kind: 'category' | 'brand', id: string, name: string) {
    return this.named(() => inTransaction(this.prisma, async (tx) => {
      const where = { where: { id } };
      const before = kind === 'category' ? await tx.category.findUnique(where) : await tx.brand.findUnique(where);
      if (!before) throw new DomainError('NOT_FOUND', 404);
      if (kind === 'category') await tx.category.update({ ...where, data: { name } });
      else await tx.brand.update({ ...where, data: { name } });
      await this.log(tx, actorId, `${kind.toUpperCase()}_RENAME`, kind === 'category' ? 'Category' : 'Brand', id,
        { name: before.name }, { name });
    }));
  }

  async list(q: string, page: number) {
    let where = {};
    if (q) {
      const [{ name }] = await this.prisma.$queryRaw<{ name: string }[]>`SELECT normalize_name(${q}) AS name`;
      const code = normalizeCode(q);
      where = { OR: [{ nameSearch: { contains: name } }, ...(code ? [{ variants: { some: { sku: { contains: code } } } }] : [])] };
    }
    const rows = await this.prisma.product.findMany({ where, include: DETAILS,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 50 });
    return rows.map(view);
  }

  async get(id: string) {
    const row = await this.prisma.product.findUnique({ where: { id }, include: DETAILS });
    if (!row) throw new DomainError('NOT_FOUND', 404);
    return view(row);
  }

  create(actorId: string, key: string, input: NewProduct) {
    return this.idempotency.run({ actorKey: `user:${actorId}`, scope: 'product.create', key, payload: input }, async (tx) => {
      await this.checkRefs(tx, input);
      const row = await tx.product.create({ data: { name: input.name, productType: input.productType,
        categoryId: input.categoryId, brandId: input.brandId ?? null } });
      await this.log(tx, actorId, 'PRODUCT_CREATE', 'Product', row.id, undefined, input);
      return { id: row.id };
    });
  }

  async update(actorId: string, id: string, changes: ProductChanges) {
    await inTransaction(this.prisma, async (tx) => {
      const before = await tx.product.findUnique({ where: { id } });
      if (!before) throw new DomainError('NOT_FOUND', 404);
      await this.checkRefs(tx, changes);
      const after = await tx.product.update({ where: { id }, data: changes });
      const pick = ({ name, categoryId, brandId, isActive }: typeof after) => ({ name, categoryId, brandId, isActive });
      await this.log(tx, actorId, 'PRODUCT_UPDATE', 'Product', id, pick(before), pick(after));
    });
  }

  /** The first price is part of the history, with no old price (SRS 5.4). */
  async addVariant(actorId: string, key: string, productId: string, input: NewVariant) {
    const sku = normalizeCode(input.sku);
    if (!sku) this.invalid('sku');
    const { price, currencyCode } = validPrice(input);
    const data = { sku, condition: input.condition ?? 'NEW', color: input.color || null, storage: input.storage || null };
    try {
      return await this.idempotency.run({ actorKey: `user:${actorId}`, scope: `variant.create:${productId}`, key,
        payload: { ...data, price, currencyCode } }, async (tx) => {
        if (!(await tx.product.findUnique({ where: { id: productId } }))) throw new DomainError('NOT_FOUND', 404);
        const row = await tx.productVariant.create({ data: { ...data, productId, salePrice: price, currencyCode } });
        await tx.productPriceHistory.create({ data: { variantId: row.id, newPrice: price, newCurrencyCode: currencyCode,
          effectiveAt: await nextEffectiveAt(tx), changedBy: actorId } });
        await this.log(tx, actorId, 'VARIANT_CREATE', 'ProductVariant', row.id, undefined, { ...data, productId, price, currencyCode });
        return { id: row.id };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('SKU_TAKEN', 409);
      throw e;
    }
  }

  async updateVariant(actorId: string, id: string, changes: VariantChanges) {
    await inTransaction(this.prisma, async (tx) => {
      const before = await this.lockVariant(tx, id);
      const after = await tx.productVariant.update({ where: { id }, data: { isActive: changes.isActive,
        color: changes.color === undefined ? undefined : changes.color || null,
        storage: changes.storage === undefined ? undefined : changes.storage || null } });
      const pick = ({ color, storage, isActive }: typeof after) => ({ color, storage, isActive });
      await this.log(tx, actorId, 'VARIANT_UPDATE', 'ProductVariant', id, pick(before), pick(after));
    });
  }

  /** SRS 5.4. Invoices keep their own copy, so this changes new operations only. */
  setPrice(actorId: string, key: string, id: string, input: PriceInput) {
    const next = validPrice(input);
    return this.idempotency.run({ actorKey: `user:${actorId}`, scope: `variant.price:${id}`, key, payload: next }, async (tx) => {
      const before = await this.lockVariant(tx, id);
      const old = { price: before.salePrice.toFixed(), currencyCode: before.currencyCode };
      if (old.price === next.price && old.currencyCode === next.currencyCode) return { changed: false };
      const last = await tx.productPriceHistory.findFirst({ where: { variantId: id }, orderBy: { effectiveAt: 'desc' } });
      await tx.productVariant.update({ where: { id }, data: { salePrice: next.price, currencyCode: next.currencyCode } });
      await tx.productPriceHistory.create({ data: { variantId: id, oldPrice: old.price, oldCurrencyCode: old.currencyCode,
        newPrice: next.price, newCurrencyCode: next.currencyCode,
        effectiveAt: await nextEffectiveAt(tx, last?.effectiveAt), changedBy: actorId } });
      await this.log(tx, actorId, 'VARIANT_PRICE', 'ProductVariant', id, old, next);
      return { changed: true };
    });
  }

  async priceHistory(variantId: string, page: number) {
    const rows = await this.prisma.productPriceHistory.findMany({ where: { variantId }, orderBy: { effectiveAt: 'desc' },
      include: { changer: { select: { fullName: true } } }, skip: (page - 1) * 50, take: 50 });
    return rows.map((r) => ({ id: r.id, oldPrice: r.oldPrice?.toFixed() ?? null, oldCurrencyCode: r.oldCurrencyCode,
      newPrice: r.newPrice.toFixed(), newCurrencyCode: r.newCurrencyCode, effectiveAt: r.effectiveAt, changedBy: r.changer.fullName }));
  }

  private async lockVariant(tx: Tx, id: string) {
    if (!(await lockRows(tx, 'product_variants', [id])).length) throw new DomainError('NOT_FOUND', 404);
    return tx.productVariant.findUniqueOrThrow({ where: { id } });
  }

  private async checkRefs(tx: Tx, input: { categoryId?: string; brandId?: string | null }) {
    if (input.categoryId && !(await tx.category.findUnique({ where: { id: input.categoryId } }))) this.invalid('categoryId');
    if (input.brandId && !(await tx.brand.findUnique({ where: { id: input.brandId } }))) this.invalid('brandId');
  }

  private invalid(key: string): never { throw new DomainError('VALIDATION_FAILED', 400, { key }); }

  private async named<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('NAME_TAKEN', 409);
      throw e;
    }
  }

  private log(tx: Tx, userId: string, action: string, entityType: string, entityId: string, before?: object, after?: object) {
    return this.audit.record(tx, { userId, action, entityType, entityId, before, after });
  }
}
