import { Inject, Injectable } from '@nestjs/common';
import { canMove, RepairStatus, REPAIR_TRANSITIONS, shopDateKey } from '@phoneshop/shared';
import { paidByInvoice, paymentState } from '../billing/invoices.service';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { lockRows, Tx } from '../common/transaction';
import { customerGroupIds } from '../customers/customer-group';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { JobResult, NewJob, SoftwareJobsService } from '../software/software-jobs.service';
import { StockService } from '../stock/stock.service';
import { Approval, CloseStatus, NewEstimate, QuotingService } from './quoting.service';

export type { Approval, CloseStatus, NewEstimate };

export interface Intake {
  customerId: string; deviceBrand: string; deviceModel: string; imei?: string; problemDescription: string;
  conditionOnIntake: string; accessoriesReceived: string; relatedTicketId?: string;
}
export interface Handover { personName: string; warrantyDays?: number; terms?: string; exclusions?: string; unpaidReason?: string }

const invalid = (key: string) => new DomainError('VALIDATION_FAILED', 400, { key });
const state = (status?: string) => new DomainError('REPAIR_STATE', 409, { status });
const CLOSED: string[] = ['REJECTED', 'UNREPAIRABLE', 'CANCELLED'];
type Ticket = Prisma.RepairTicketGetPayload<object>;

@Injectable()
export class RepairsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(SettingsService) private readonly settings: SettingsService,
              @Inject(StockService) private readonly stock: StockService,
              @Inject(QuotingService) private readonly quoting: QuotingService,
              @Inject(SoftwareJobsService) private readonly jobs: SoftwareJobsService) {}

  /** Every change to a ticket is idempotent and runs under its row lock (SRS 14.5, 14.11). */
  private change<T>(userId: string, action: string, key: string, id: string, payload: unknown, work: (tx: Tx, ticket: Ticket) => Promise<T>) {
    return this.idem.run({ actorKey: userId, scope: `repair.${action}:${id}`, key, payload }, async (tx) => {
      await lockRows(tx, 'repair_tickets', [id]);
      const ticket = await tx.repairTicket.findUnique({ where: { id } });
      if (!ticket) throw new DomainError('NOT_FOUND', 404);
      const result = await work(tx, ticket);
      await this.audit.record(tx, { userId, action: `repair.${action}`, entityType: 'repair_ticket', entityId: id, after: payload as object });
      return result;
    });
  }

  private async setStatus(tx: Tx, userId: string, ticket: Ticket, to: RepairStatus, closeReason?: string) {
    if (!canMove(ticket.status as RepairStatus, to)) throw state(ticket.status);
    await tx.repairTicket.update({ where: { id: ticket.id }, data: { status: to, closeReason } });
    await tx.repairStatusHistory.create({ data: { repairTicketId: ticket.id, fromStatus: ticket.status, toStatus: to, changedBy: userId } });
    ticket.status = to;
  }

  /** SRS 8.1. Staff intake: the device is in the shop. */
  intake(userId: string, key: string, input: Intake) {
    return this.idem.run({ actorKey: userId, scope: 'repair.intake', key, payload: input }, async (tx) => {
      await lockRows(tx, 'customers', [input.customerId]);
      const customer = await tx.customer.findUnique({ where: { id: input.customerId } });
      if (!customer) throw new DomainError('NOT_FOUND', 404);
      if (customer.mergedIntoCustomerId) throw new DomainError('CUSTOMER_MERGED', 409);
      if (input.relatedTicketId) {
        const warranty = await tx.warranty.findUnique({ where: { repairTicketId: input.relatedTicketId } });
        const original = await tx.repairTicket.findUnique({ where: { id: input.relatedTicketId } });
        if (!warranty || !original || warranty.voidedAt || warranty.endsAt <= new Date()
          || !(await customerGroupIds(tx, customer.id)).includes(original.customerId)) throw new DomainError('REPAIR_WARRANTY', 409);
      }
      const { id: branchId } = await tx.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
      const year = Number(shopDateKey(new Date()).slice(0, 4));
      const [{ last }] = await tx.$queryRaw<{ last: number }[]>`
        INSERT INTO "repair_counters" AS c ("year","last") VALUES (${year}, 1)
        ON CONFLICT ("year") DO UPDATE SET "last" = c."last" + 1 RETURNING "last"`;
      const ticketNumber = `RP-${year}-${String(last).padStart(6, '0')}`;
      const row = await tx.repairTicket.create({ data: { ...input, ticketNumber, branchId, channel: 'STORE', status: 'RECEIVED',
        customerNameSnapshot: customer.fullName, contactPhoneSnapshot: customer.phoneNormalized,
        createdBy: userId, receivedBy: userId, receivedAt: new Date() } });
      await tx.repairStatusHistory.create({ data: { repairTicketId: row.id, toStatus: 'RECEIVED', changedBy: userId } });
      await this.audit.record(tx, { userId, action: 'repair.intake', entityType: 'repair_ticket', entityId: row.id, after: input });
      return { id: row.id, ticketNumber };
    });
  }

  diagnose(userId: string, key: string, id: string, diagnosis: string) {
    return this.change(userId, 'diagnose', key, id, { diagnosis }, async (tx, t) => {
      if (t.status === 'RECEIVED') await this.setStatus(tx, userId, t, 'DIAGNOSING');
      else if (!['DIAGNOSING', 'IN_REPAIR', 'TESTING'].includes(t.status)) throw state(t.status);
      await tx.repairDiagnosis.create({ data: { repairTicketId: id, technicianId: userId, diagnosis } });
      return { id };
    });
  }

  assignSelf(userId: string, key: string, id: string) {
    return this.change(userId, 'assign', key, id, {}, async (tx, t) => {
      if (t.status === 'DELIVERED' || CLOSED.includes(t.status)) throw state(t.status);
      await tx.repairAssignment.create({ data: { repairTicketId: id, technicianId: userId, assignedBy: userId } });
      return { id };
    });
  }

  /** SRS 8.3: a new version supersedes the pending one; work stops until it is approved. */
  estimate(userId: string, permissions: Set<string>, key: string, id: string, input: NewEstimate) {
    return this.change(userId, 'estimate', key, id, input, async (tx, t) => {
      if (t.status !== 'AWAITING_APPROVAL' && !canMove(t.status as RepairStatus, 'AWAITING_APPROVAL')) throw state(t.status);
      const row = await this.quoting.create(tx, userId, permissions, { repairTicketId: id }, input,
        { free: !!t.relatedTicketId, softwareOnly: false });
      if (t.status !== 'AWAITING_APPROVAL') await this.setStatus(tx, userId, t, 'AWAITING_APPROVAL');
      return row;
    });
  }

  /** SRS 8.3, 14.8. */
  approve(userId: string, key: string, id: string, input: Approval) {
    return this.change(userId, 'approve', key, id, input, async (tx, t) => {
      if (t.status !== 'AWAITING_APPROVAL') throw state(t.status);
      const { closesAs, ...invoice } = await this.quoting.approve(tx, userId, { repairTicketId: id }, t.customerId, input);
      await this.setStatus(tx, userId, t, closesAs ?? 'APPROVED');
      return invoice;
    });
  }

  /** SRS 8.6: software work linked to a ticket is priced on the ticket's quote and invoice. */
  addJob(userId: string, key: string, id: string, input: NewJob) {
    return this.change(userId, 'job', key, id, input, async (tx, t) => {
      if (!['IN_REPAIR', 'TESTING'].includes(t.status)) throw state(t.status);
      return this.jobs.add(tx, userId, { repairTicketId: id }, input);
    });
  }

  consent(userId: string, key: string, id: string, jobId: string, consentReference: string) {
    return this.change(userId, 'consent', key, id, { jobId, consentReference }, async (tx, t) => {
      if (t.status === 'DELIVERED' || CLOSED.includes(t.status)) throw state(t.status);
      return this.jobs.consent(tx, { repairTicketId: id }, jobId, consentReference);
    });
  }

  completeJob(userId: string, key: string, id: string, jobId: string, input: JobResult) {
    return this.change(userId, 'job-complete', key, id, { jobId, ...input }, async (tx, t) => {
      if (!['IN_REPAIR', 'TESTING'].includes(t.status)) throw state(t.status);
      return this.jobs.complete(tx, userId, { repairTicketId: id }, jobId, input);
    });
  }

  move(userId: string, key: string, id: string, to: 'IN_REPAIR' | 'TESTING' | 'READY') {
    return this.change(userId, 'move', key, id, { to }, async (tx, t) => {
      // SRS 8.3, 17.6
      if (to === 'IN_REPAIR' && !(await this.quoting.authorized(tx, { repairTicketId: id })))
        throw new DomainError('REPAIR_NOT_AUTHORIZED', 409);
      if (to === 'READY') {
        await this.jobs.assertNonePending(tx, { repairTicketId: id });
        // Only the results recorded since testing last began count.
        const since = await tx.repairStatusHistory.findFirst({ where: { repairTicketId: id, toStatus: 'TESTING' }, orderBy: { changedAt: 'desc' } });
        const tests = await tx.repairTest.findMany({ where: { repairTicketId: id, createdAt: { gte: since?.changedAt } }, orderBy: { createdAt: 'asc' } });
        const latest = new Map(tests.map((x) => [x.testName, x.result]));
        if (!latest.size || [...latest.values()].includes('FAIL')) throw new DomainError('REPAIR_TESTS', 409);
      }
      await this.setStatus(tx, userId, t, to);
      return { id, status: to };
    });
  }

  test(userId: string, key: string, id: string, input: { testName: string; result: 'PASS' | 'FAIL' }) {
    return this.change(userId, 'test', key, id, input, async (tx, t) => {
      if (t.status !== 'TESTING') throw state(t.status);
      await tx.repairTest.create({ data: { ...input, repairTicketId: id, createdBy: userId } });
      return { id };
    });
  }

  /** SRS 8.5: consuming is the approval; the stock check and the decrement are one statement. */
  consumePart(userId: string, key: string, id: string, input: { variantId: string; quantity: number }) {
    return this.change(userId, 'part', key, id, input, async (tx, t) => {
      if (!['IN_REPAIR', 'TESTING'].includes(t.status)) throw state(t.status);
      const { variantId, quantity } = input;
      if (!Number.isInteger(quantity) || quantity < 1) throw invalid('quantity');
      const v = await tx.productVariant.findUnique({ where: { id: variantId }, include: { product: true } });
      if (!v) throw new DomainError('NOT_FOUND', 404);
      if (v.product.productType !== 'SPARE_PART') throw new DomainError('REPAIR_PART', 409);
      if (!v.isActive || !v.product.isActive) throw new DomainError('ITEM_INACTIVE', 409);
      const rows = await tx.$queryRaw<{ cost: string | null }[]>`
        UPDATE "inventories" SET "quantity" = "quantity" - ${quantity}::int
        WHERE "branchId" = ${t.branchId}::uuid AND "variantId" = ${variantId}::uuid AND "quantity" - ${quantity}::int >= "reservedQuantity"
        RETURNING "averageCostYER"::text AS cost`;
      if (!rows[0]) throw new DomainError('STOCK_UNAVAILABLE', 409, { variantId });
      if (rows[0].cost === null) throw new DomainError('COST_REQUIRED', 400);
      const movement = await tx.stockMovement.create({ data: { branchId: t.branchId, variantId, quantity: -quantity,
        movementType: 'REPAIR_PART', sourceType: 'REPAIR_TICKET', sourceId: id, performedBy: userId, reason: 'repair',
        unitCostYER: rows[0].cost } });
      const part = await tx.repairPart.create({ data: { repairTicketId: id, variantId, quantity, stockMovementId: movement.id, createdBy: userId } });
      return { id: part.id };
    });
  }

  /** An unfitted part goes back whole, at the cost it left with. */
  returnPart(userId: string, key: string, id: string, partId: string, reason: string) {
    return this.change(userId, 'part-return', key, id, { partId, reason }, async (tx, t) => {
      if (t.status === 'DELIVERED' || (await tx.repairHandover.count({ where: { repairTicketId: id } }))) throw state(t.status);
      const part = await tx.repairPart.findFirst({ where: { id: partId, repairTicketId: id } });
      if (!part) throw new DomainError('NOT_FOUND', 404);
      if (part.returnedAt) throw new DomainError('REPAIR_PART', 409);
      const out = await tx.stockMovement.findUniqueOrThrow({ where: { id: part.stockMovementId } });
      await this.stock.addQuantity(tx, t.branchId, part.variantId, part.quantity, out.unitCostYER!.toFixed());
      const movement = await tx.stockMovement.create({ data: { branchId: t.branchId, variantId: part.variantId, quantity: part.quantity,
        movementType: 'REPAIR_PART_RETURN', sourceType: 'REPAIR_TICKET', sourceId: id, performedBy: userId, reason, unitCostYER: out.unitCostYER } });
      await tx.repairPart.update({ where: { id: partId }, data: { returnMovementId: movement.id, returnedBy: userId, returnedAt: new Date(), returnReason: reason } });
      return { id: partId };
    });
  }

  /** SRS 8.3: the shop is owed nothing. If a fee is owed, quote it with `closesAs` instead. */
  close(userId: string, permissions: Set<string>, key: string, id: string, input: { status: CloseStatus; reason: string }) {
    const needed = { REJECTED: 'repairs.record_approval', CANCELLED: 'repairs.intake', UNREPAIRABLE: 'repairs.work' }[input.status];
    if (!permissions.has(needed)) throw new DomainError('FORBIDDEN', 403);
    return this.change(userId, 'close', key, id, input, async (tx, t) => {
      await this.setStatus(tx, userId, t, input.status, input.reason);
      await this.quoting.dropOpen(tx, userId, { repairTicketId: id }, input.reason);
      return { id, status: input.status };
    });
  }

  /** SRS 8.2, 11.1: final delivery, or giving an unrepaired device back. */
  handover(userId: string, permissions: Set<string>, key: string, id: string, input: Handover) {
    return this.change(userId, 'handover', key, id, input, async (tx, t) => {
      const delivery = t.status === 'READY';
      if ((!delivery && !(CLOSED.includes(t.status) && t.receivedAt)) || (await tx.repairHandover.count({ where: { repairTicketId: id } })))
        throw state(t.status);
      const unpaid = await this.quoting.hasBalance(tx, { repairTicketId: id });
      if (unpaid && !(permissions.has('repairs.deliver_unpaid') && input.unpaidReason)) throw new DomainError('REPAIR_UNPAID', 409);
      await tx.repairHandover.create({ data: { repairTicketId: id, handoverType: delivery ? 'DELIVERY' : 'RETURN_UNREPAIRED',
        personName: input.personName, unpaidReason: unpaid ? input.unpaidReason : null, handledBy: userId } });
      if (!delivery) return { id, status: t.status };
      await this.setStatus(tx, userId, t, 'DELIVERED');
      // Rework under warranty neither starts a new warranty nor extends the old one.
      const days = t.relatedTicketId ? 0 : input.warrantyDays ?? Number(await this.settings.get('warranty.repairDays', tx));
      if (!Number.isInteger(days) || days < 0 || days > 3650) throw invalid('warrantyDays');
      const now = new Date();
      if (days) await tx.warranty.create({ data: { warrantyType: 'REPAIR', repairTicketId: id, startsAt: now,
        endsAt: new Date(now.getTime() + days * 86_400_000),
        terms: input.terms ?? await this.settings.get('warranty.repairTerms', tx),
        exclusions: input.exclusions ?? await this.settings.get('warranty.repairExclusions', tx) } });
      return { id, status: 'DELIVERED' };
    });
  }

  /** By ticket number, IMEI or phone (SRS 11.1, 17.9). */
  list(status: string | undefined, q: string | undefined, page: number) {
    return this.prisma.repairTicket.findMany({
      where: { status, ...(q && { OR: [{ ticketNumber: q.toUpperCase() }, { imei: q }, { contactPhoneSnapshot: { contains: q } }] }) },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 50 });
  }

  async get(id: string, withCost: boolean) {
    const db = this.prisma;
    const ticket = await db.repairTicket.findUnique({ where: { id } });
    if (!ticket) throw new DomainError('NOT_FOUND', 404);
    const where = { repairTicketId: id };
    const invoices = await db.invoice.findMany({ where, orderBy: { issuedAt: 'asc' } });
    const paid = await paidByInvoice(db, invoices.map((i) => i.id));
    const parts = await db.repairPart.findMany({ where, orderBy: { createdAt: 'asc' } });
    const variants = await db.productVariant.findMany({ where: { id: { in: parts.map((p) => p.variantId) } }, include: { product: true } });
    const movements = withCost ? await db.stockMovement.findMany({ where: { id: { in: parts.map((p) => p.stockMovementId) } } }) : [];
    return {
      ...ticket,
      nextStatuses: REPAIR_TRANSITIONS[ticket.status as RepairStatus],
      history: await db.repairStatusHistory.findMany({ where, orderBy: { changedAt: 'asc' } }),
      diagnoses: await db.repairDiagnosis.findMany({ where, orderBy: { createdAt: 'asc' } }),
      assignments: await db.repairAssignment.findMany({ where, orderBy: { assignedAt: 'asc' } }),
      estimates: (await db.repairEstimate.findMany({ where, orderBy: { version: 'desc' }, include: { items: { orderBy: { position: 'asc' } }, approval: true } }))
        .map((e) => ({ ...e, totalAmount: e.totalAmount.toFixed(), expired: e.status === 'PENDING' && e.validUntil <= new Date(),
          items: e.items.map((i) => ({ ...i, unitPrice: i.unitPrice.toFixed(), discountAmount: i.discountAmount.toFixed() })) })),
      invoices: invoices.map((i) => {
        const settled = paid.get(i.id) ?? new Prisma.Decimal(0), open = i.status === 'ISSUED';
        return { id: i.id, invoiceNumber: i.invoiceNumber, status: i.status, currencyCode: i.currencyCode, totalAmount: i.totalAmount.toFixed(),
          paidAmount: settled.toFixed(), remainingAmount: open ? Prisma.Decimal.max(i.totalAmount.minus(settled), 0).toFixed() : '0',
          paymentStatus: open ? paymentState(i.totalAmount, settled) : null };
      }),
      parts: parts.map((p) => {
        const v = variants.find((x) => x.id === p.variantId)!;
        return { ...p, sku: v.sku, name: v.product.name,
          ...(withCost && { unitCostYER: movements.find((m) => m.id === p.stockMovementId)?.unitCostYER?.toFixed() ?? null }) };
      }),
      jobs: await this.jobs.list(db, where),
      tests: await db.repairTest.findMany({ where, orderBy: { createdAt: 'asc' } }),
      handover: await db.repairHandover.findUnique({ where }),
      warranty: await db.warranty.findUnique({ where }),
    };
  }

  /** Lists for the ticket screen: technicians have no access to the catalog screens' cost data. */
  async spareParts() {
    const rows = await this.prisma.productVariant.findMany({ where: { isActive: true, product: { isActive: true, productType: 'SPARE_PART' } },
      include: { product: true }, orderBy: { sku: 'asc' }, take: 500 });
    return rows.map((v) => ({ id: v.id, sku: v.sku, name: v.product.name }));
  }
}
