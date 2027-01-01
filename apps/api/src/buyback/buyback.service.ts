import { Inject, Injectable } from '@nestjs/common';
import { APPROVAL_CHANNELS, BuybackStatus, CurrencyCode, parseAmount, SELLER_ID_TYPES } from '@phoneshop/shared';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { lockRows, Tx } from '../common/transaction';
import { ExchangeRatesService } from '../currencies/exchange-rates.service';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { activeWarranties, restoreWarranties, voidOnReacquisition } from '../warranties/reacquisition';

export interface NewRequest {
  customerId: string; deviceDescription: string; sellerIdType: (typeof SELLER_ID_TYPES)[number]; sellerIdNumber: string; ownershipDeclared: true;
}
export interface Inspection {
  variantId: string; imei?: string; serialNumber?: string; condition: string; ownershipCheck: 'PASSED' | 'FAILED'; notes?: string;
}
export interface Offer { amount: string; currencyCode: CurrencyCode; validUntil: string }
export interface Response { accept: boolean; approvalChannel: (typeof APPROVAL_CHANNELS)[number]; evidenceReference?: string }

const invalid = (key: string) => new DomainError('VALIDATION_FAILED', 400, { key });
const OPEN: BuybackStatus[] = ['OPEN', 'INSPECTED', 'OFFERED'];

@Injectable()
export class BuybackService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(ExchangeRatesService) private readonly rates: ExchangeRatesService) {}

  private async locked(tx: Tx, id: string, ...allowed: BuybackStatus[]) {
    await lockRows(tx, 'buyback_requests', [id]);
    const r = await tx.buybackRequest.findUnique({ where: { id } });
    if (!r) throw new DomainError('NOT_FOUND', 404);
    if (!allowed.includes(r.status as BuybackStatus)) throw new DomainError('BUYBACK_STATE', 409, { status: r.status });
    return r;
  }

  private log(tx: Tx, userId: string, action: string, entityId: string, after: object) {
    return this.audit.record(tx, { userId, action: `buyback.${action}`, entityType: 'buyback_request', entityId, after });
  }

  private async usedVariant(tx: Tx, id: string) {
    const v = await tx.productVariant.findUnique({ where: { id }, include: { product: true } });
    if (!v) throw new DomainError('NOT_FOUND', 404);
    if (v.stockType !== 'SERIALIZED' || v.condition !== 'USED') throw new DomainError('BUYBACK_VARIANT', 409);
    if (!v.isActive || !v.product.isActive) throw new DomainError('ITEM_INACTIVE', 409);
    return v;
  }

  private latestInspection(db: Tx | PrismaService, buybackRequestId: string) {
    return db.deviceInspection.findFirst({ where: { buybackRequestId }, orderBy: { seq: 'desc' } });
  }

  private supersede(tx: Tx, buybackRequestId: string) {
    return tx.buybackOffer.updateMany({ where: { buybackRequestId, status: { in: ['PENDING', 'ACCEPTED'] } }, data: { status: 'SUPERSEDED' } });
  }

  open(userId: string, key: string, input: NewRequest) {
    return this.idem.run({ actorKey: userId, scope: 'buyback.open', key, payload: input }, async (tx) => {
      if (input.ownershipDeclared !== true) throw invalid('ownershipDeclared');
      await lockRows(tx, 'customers', [input.customerId]);
      const c = await tx.customer.findUnique({ where: { id: input.customerId } });
      if (!c) throw new DomainError('NOT_FOUND', 404);
      if (c.mergedIntoCustomerId) throw new DomainError('CUSTOMER_MERGED', 409);
      const { id: branchId } = await tx.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
      const { id } = await tx.buybackRequest.create({ data: { ...input, branchId, createdBy: userId,
        customerNameSnapshot: c.fullName, contactPhoneSnapshot: c.phoneNormalized } });
      // The ID number stays on the record only, not in the audit log.
      await this.log(tx, userId, 'open', id, { customerId: c.id, deviceDescription: input.deviceDescription });
      return { id };
    });
  }

  /** A new inspection voids any earlier offer. */
  inspect(userId: string, key: string, id: string, input: Inspection) {
    return this.idem.run({ actorKey: userId, scope: `buyback.inspect:${id}`, key, payload: input }, async (tx) => {
      await this.locked(tx, id, ...OPEN);
      if (!input.imei && !input.serialNumber) throw invalid('imei');
      await this.usedVariant(tx, input.variantId);
      const row = await tx.deviceInspection.create({ data: { ...input, buybackRequestId: id, inspectedBy: userId } });
      await this.supersede(tx, id);
      await tx.buybackRequest.update({ where: { id }, data: { status: 'INSPECTED' } });
      await this.log(tx, userId, 'inspect', id, input);
      return { id: row.id };
    });
  }

  offer(userId: string, key: string, id: string, input: Offer) {
    return this.idem.run({ actorKey: userId, scope: `buyback.offer:${id}`, key, payload: input }, async (tx) => {
      await this.locked(tx, id, 'INSPECTED', 'OFFERED');
      const inspection = await this.latestInspection(tx, id);
      if (inspection?.ownershipCheck !== 'PASSED') throw new DomainError('BUYBACK_OWNERSHIP', 409);
      const amount = parseAmount(input.amount, input.currencyCode);
      if (!amount) throw invalid('amount');
      const validUntil = new Date(input.validUntil);
      if (!(validUntil.getTime() > Date.now())) throw invalid('validUntil');
      const version = (await tx.buybackOffer.count({ where: { buybackRequestId: id } })) + 1;
      await this.supersede(tx, id);
      const row = await tx.buybackOffer.create({ data: { buybackRequestId: id, inspectionId: inspection.id, version,
        offeredAmount: amount, currencyCode: input.currencyCode, validUntil, createdBy: userId } });
      await tx.buybackRequest.update({ where: { id }, data: { status: 'OFFERED' } });
      await this.log(tx, userId, 'offer', id, { ...input, version });
      return { id: row.id, version };
    });
  }

  respond(userId: string, key: string, id: string, offerId: string, input: Response) {
    return this.idem.run({ actorKey: userId, scope: `buyback.respond:${offerId}`, key, payload: input }, async (tx) => {
      await this.locked(tx, id, 'OFFERED');
      const offer = await tx.buybackOffer.findFirst({ where: { buybackRequestId: id }, orderBy: { version: 'desc' } });
      if (offer?.id !== offerId) throw new DomainError('BUYBACK_OFFER_OUTDATED', 409);
      if (offer.status !== 'PENDING') throw new DomainError('BUYBACK_STATE', 409);
      if (input.accept && offer.validUntil <= new Date()) throw new DomainError('BUYBACK_OFFER_EXPIRED', 409);
      const status = input.accept ? 'ACCEPTED' : 'DECLINED';
      await tx.buybackOffer.update({ where: { id: offerId }, data: { status, respondedAt: new Date(), respondedBy: userId,
        approvalChannel: input.approvalChannel, evidenceReference: input.evidenceReference } });
      if (!input.accept) await tx.buybackRequest.update({ where: { id }, data: { status: 'INSPECTED' } });
      await this.log(tx, userId, 'respond', id, { offerId, ...input });
      return { id: offerId, status };
    });
  }

  close(userId: string, key: string, id: string, input: { status: 'REJECTED' | 'CANCELLED'; reason: string }) {
    return this.idem.run({ actorKey: userId, scope: `buyback.close:${id}`, key, payload: input }, async (tx) => {
      await this.locked(tx, id, ...OPEN);
      await this.supersede(tx, id);
      await tx.buybackRequest.update({ where: { id }, data: { status: input.status, closeReason: input.reason } });
      await this.log(tx, userId, 'close', id, input);
      return { id, status: input.status };
    });
  }

  /** SRS 9.1, 14.9: ownership, stock, cost and warranties change together. No money moves here. */
  complete(userId: string, key: string, id: string) {
    return this.idem.run({ actorKey: userId, scope: `buyback.complete:${id}`, key, payload: {} }, async (tx) => {
      const request = await this.locked(tx, id, 'OFFERED');
      const offer = await tx.buybackOffer.findFirst({ where: { buybackRequestId: id }, orderBy: { version: 'desc' } });
      if (offer?.status !== 'ACCEPTED') throw new DomainError('BUYBACK_STATE', 409);
      if (offer.validUntil <= new Date()) throw new DomainError('BUYBACK_OFFER_EXPIRED', 409);
      const inspection = (await this.latestInspection(tx, id))!;
      const { imei, serialNumber, variantId } = inspection;
      await this.usedVariant(tx, variantId);
      const { branchId } = request;
      const currency = offer.currencyCode as CurrencyCode;
      const { exchangeRate, amountYER } = await this.rates.snapshot(offer.offeredAmount.toFixed(), currency, undefined, tx);
      const { unitId, previous } = await this.takeUnit(tx, branchId, variantId, imei, serialNumber);
      const sold = await tx.saleItem.findFirst({ where: { productUnitId: unitId, releasedAt: null } });

      const t = await tx.buybackTransaction.create({ data: { branchId, buybackRequestId: id, offerId: offer.id, productUnitId: unitId,
        agreedAmount: offer.offeredAmount, currencyCode: currency, exchangeRate, agreedAmountYER: amountYER, completedBy: userId,
        previousStatus: previous?.status, previousVariantId: previous?.variantId, previousBranchId: previous?.branchId,
        previousSerialNumber: previous?.serialNumber, releasedSaleItemId: sold?.id } });
      // SRS 14.3: the earlier sale line stops holding the device.
      if (sold) await tx.saleItem.update({ where: { id: sold.id }, data: { releasedAt: new Date() } });
      const voided = await voidOnReacquisition(tx, userId, unitId, imei, t.id);
      await tx.productUnitAcquisition.create({ data: { productUnitId: unitId, variantId, costSource: 'BUYBACK',
        buybackTransactionId: t.id, unitCost: offer.offeredAmount, currencyCode: currency, exchangeRate, unitCostYER: amountYER } });
      await tx.stockMovement.create({ data: { branchId, variantId, productUnitId: unitId, quantity: 1, movementType: 'BUYBACK',
        sourceType: 'BUYBACK_TRANSACTION', sourceId: t.id, performedBy: userId, reason: 'buyback', unitCostYER: amountYER } });
      await tx.buybackRequest.update({ where: { id }, data: { status: 'COMPLETED' } });
      await this.log(tx, userId, 'complete', id, { transactionId: t.id, productUnitId: unitId, voidedWarranties: voided });
      return { id: t.id, productUnitId: unitId };
    });
  }

  /** SRS 5.4: a device the shop owned before keeps its record (matched by IMEI only). */
  private async takeUnit(tx: Tx, branchId: string, variantId: string, imei: string | null, serialNumber: string | null) {
    const created = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "product_units" ("id","variantId","imei","serialNumber","status","branchId")
      VALUES (gen_random_uuid(), ${variantId}::uuid, ${imei}, ${serialNumber}, 'AVAILABLE', ${branchId}::uuid)
      ON CONFLICT DO NOTHING RETURNING "id"`;
    if (created[0]) return { unitId: created[0].id, previous: null };
    const found = await tx.$queryRaw<{ id: string; status: string; variantId: string; branchId: string; serialNumber: string | null }[]>`
      SELECT "id","status","variantId","branchId","serialNumber" FROM "product_units" WHERE "imei" = ${imei} FOR UPDATE`;
    const previous = found[0];
    if (!previous || !['SOLD', 'RECEIPT_REVERSED', 'BUYBACK_REVERSED'].includes(previous.status))
      throw new DomainError('IMEI_TAKEN', 409, { imei });
    await tx.productUnit.update({ where: { id: previous.id },
      data: { status: 'AVAILABLE', variantId, branchId, serialNumber: serialNumber ?? previous.serialNumber } });
    return { unitId: previous.id, previous };
  }

  /** Undoes a completed buyback while the device is untouched and unpaid. */
  reverse(userId: string, key: string, id: string, reason: string) {
    return this.idem.run({ actorKey: userId, scope: `buyback.reverse:${id}`, key, payload: { reason } }, async (tx) => {
      await this.locked(tx, id, 'COMPLETED');
      const { id: transactionId } = await tx.buybackTransaction.findUniqueOrThrow({ where: { buybackRequestId: id } });
      await lockRows(tx, 'buyback_transactions', [transactionId]); // waits for a payment in progress
      const t = await tx.buybackTransaction.findUniqueOrThrow({ where: { id: transactionId } });
      if (await tx.buybackPaymentAllocation.count({ where: { buybackTransactionId: t.id, reversedAt: null } }))
        throw new DomainError('BUYBACK_PAID', 409);
      await lockRows(tx, 'product_units', [t.productUnitId]);
      const unit = await tx.productUnit.findUniqueOrThrow({ where: { id: t.productUnitId } });
      const cycle = await tx.productUnitAcquisition.findFirst({ where: { buybackTransactionId: t.id, endedAt: null } });
      const movement = await tx.stockMovement.findFirstOrThrow({ where: { sourceId: t.id, movementType: 'BUYBACK' } });
      // A sale that was later returned also counts: the history must not lose its cost cycle.
      const used = await tx.stockMovement.count({ where: { productUnitId: unit.id, seq: { gt: movement.seq }, quantity: { lt: 0 } } });
      if (unit.status !== 'AVAILABLE' || !cycle || used) throw new DomainError('BUYBACK_CONSUMED', 409);
      const costs = await tx.unitCostAdjustment.findMany({ where: { acquisitionId: cycle.id } });
      if (costs.some((c) => c.type !== 'REVERSAL' && !costs.some((x) => x.reversesId === c.id))) throw new DomainError('UNIT_HAS_COSTS', 409);

      const now = new Date();
      await tx.productUnitAcquisition.update({ where: { id: cycle.id }, data: { endedAt: now, voidedAt: now } });
      await tx.productUnit.update({ where: { id: unit.id }, data: t.previousStatus
        ? { status: t.previousStatus, variantId: t.previousVariantId!, branchId: t.previousBranchId!, serialNumber: t.previousSerialNumber }
        : { status: 'BUYBACK_REVERSED' } });
      if (t.releasedSaleItemId) await tx.saleItem.update({ where: { id: t.releasedSaleItemId }, data: { releasedAt: null } });
      await restoreWarranties(tx, t.id);
      await tx.stockMovement.create({ data: { branchId: movement.branchId, variantId: movement.variantId, productUnitId: unit.id,
        quantity: -1, movementType: 'BUYBACK_REVERSAL', sourceType: 'BUYBACK_TRANSACTION', sourceId: t.id, performedBy: userId,
        reason, unitCostYER: movement.unitCostYER } });
      await tx.buybackTransaction.update({ where: { id: t.id }, data: { status: 'REVERSED', reversedAt: now, reversedBy: userId, reversalReason: reason } });
      await tx.buybackRequest.update({ where: { id }, data: { status: 'REVERSED', closeReason: reason } });
      await this.log(tx, userId, 'reverse', id, { transactionId: t.id, reason });
      return { id, status: 'REVERSED' };
    });
  }

  private async paid(ids: string[]) {
    const rows = await this.prisma.buybackPaymentAllocation.groupBy({ by: ['buybackTransactionId'],
      where: { buybackTransactionId: { in: ids }, reversedAt: null }, _sum: { documentCurrencyAmount: true } });
    return new Map(rows.map((r) => [r.buybackTransactionId, r._sum.documentCurrencyAmount ?? new Prisma.Decimal(0)]));
  }

  /** For whoever pays (SRS 9.2): amounts and names, no identity documents. */
  async payables() {
    const rows = await this.prisma.$queryRaw<{ id: string; customer: string; device: string; currencyCode: string; remaining: string }[]>`
      SELECT t."id", r."customerNameSnapshot" AS customer, r."deviceDescription" AS device, t."currencyCode",
        (t."agreedAmount" - coalesce(sum(a."documentCurrencyAmount"), 0))::text AS remaining
      FROM "buyback_transactions" t JOIN "buyback_requests" r ON r."id" = t."buybackRequestId"
      LEFT JOIN "buyback_payment_allocations" a ON a."buybackTransactionId" = t."id" AND a."reversedAt" IS NULL
      WHERE t."status" = 'COMPLETED' GROUP BY t."id", r."id"
      HAVING t."agreedAmount" > coalesce(sum(a."documentCurrencyAmount"), 0) ORDER BY t."completedAt" LIMIT 200`;
    return rows;
  }

  async variants() {
    const rows = await this.prisma.productVariant.findMany({ where: { condition: 'USED', stockType: 'SERIALIZED', isActive: true,
      product: { isActive: true } }, include: { product: true }, orderBy: { sku: 'asc' } });
    return rows.map((v) => ({ id: v.id, sku: v.sku, name: v.product.name }));
  }

  async list(status: BuybackStatus | undefined, page: number) {
    const rows = await this.prisma.buybackRequest.findMany({ where: { status }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: (page - 1) * 50, take: 50 });
    return rows.map((r) => ({ id: r.id, status: r.status, customer: r.customerNameSnapshot, device: r.deviceDescription, createdAt: r.createdAt }));
  }

  async get(id: string) {
    const r = await this.prisma.buybackRequest.findUnique({ where: { id } });
    if (!r) throw new DomainError('NOT_FOUND', 404);
    const inspection = await this.latestInspection(this.prisma, id);
    const offers = await this.prisma.buybackOffer.findMany({ where: { buybackRequestId: id }, orderBy: { version: 'desc' } });
    const t = await this.prisma.buybackTransaction.findUnique({ where: { buybackRequestId: id } });
    const paid = (t && (await this.paid([t.id])).get(t.id)) ?? new Prisma.Decimal(0);
    // Decision 1: the employee tells the seller before approval that these will end.
    const unit = inspection?.imei ? await this.prisma.productUnit.findFirst({ where: { imei: inspection.imei } }) : null;
    const warranties = OPEN.includes(r.status as BuybackStatus) && inspection
      ? await activeWarranties(this.prisma, unit?.id ?? null, inspection.imei) : [];
    return { ...r, inspection: inspection && { ...inspection, seq: undefined },
      activeWarranties: warranties.map((w) => ({ id: w.id, type: w.warrantyType, endsAt: w.endsAt })),
      offers: offers.map((o) => ({ id: o.id, version: o.version, amount: o.offeredAmount.toFixed(), currencyCode: o.currencyCode,
        validUntil: o.validUntil, status: o.status, approvalChannel: o.approvalChannel, respondedAt: o.respondedAt })),
      transaction: t && { id: t.id, productUnitId: t.productUnitId, status: t.status, currencyCode: t.currencyCode,
        agreedAmount: t.agreedAmount.toFixed(), exchangeRate: t.exchangeRate.toFixed(), agreedAmountYER: t.agreedAmountYER.toFixed(),
        paidAmount: paid.toFixed(), remainingAmount: t.status === 'COMPLETED' ? t.agreedAmount.minus(paid).toFixed() : '0' } };
  }
}
