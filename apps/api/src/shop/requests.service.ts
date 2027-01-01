import { Inject, Injectable } from '@nestjs/common';
import { canMove, canMoveSoftware, RepairStatus, shopDateKey, SoftwareStatus } from '@phoneshop/shared';
import { paidByInvoice } from '../billing/invoices.service';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { lockRows, Tx } from '../common/transaction';
import { customerGroupIds } from '../customers/customer-group';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { QuotingService } from '../repairs/quoting.service';
import { customerOf } from './customer';

export type Kind = 'repair' | 'software';
export interface NewRequest {
  channel: 'WEBSITE' | 'MOBILE_APP'; deviceBrand: string; deviceModel: string; imei?: string; problemDescription: string;
}
export const MAX_OPEN_REQUESTS = 5;

/** What differs between the two request types; the rules are the same (SRS 8.1, 8.6). */
const KINDS = {
  repair: { table: 'repair_tickets', counter: Prisma.raw('"repair_counters"'), prefix: 'RP', entity: 'repair_ticket', state: 'REPAIR_STATE',
    owner: (id: string) => ({ repairTicketId: id }), can: (f: string, t: string) => canMove(f as RepairStatus, t as RepairStatus) },
  software: { table: 'software_requests', counter: Prisma.raw('"software_counters"'), prefix: 'SW', entity: 'software_request', state: 'SOFTWARE_STATE',
    owner: (id: string) => ({ softwareRequestId: id }), can: (f: string, t: string) => canMoveSoftware(f as SoftwareStatus, t as SoftwareStatus) },
} as const;

interface Row { id: string; customerId: string; status: string; createdAt: Date; deviceBrand: string; deviceModel: string; problemDescription: string }

@Injectable()
export class RequestsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(QuotingService) private readonly quoting: QuotingService) {}

  // The two Prisma delegates share these fields but not a type.
  private model(db: Tx, kind: Kind) { return (kind === 'repair' ? db.repairTicket : db.softwareRequest) as unknown as Tx['repairTicket']; }
  private number(kind: Kind, row: object) { return (row as { ticketNumber?: string; requestNumber?: string })[kind === 'repair' ? 'ticketNumber' : 'requestNumber']!; }

  private async history(tx: Tx, kind: Kind, id: string, fromStatus: string | undefined, toStatus: string, changedBy: string) {
    const data = { fromStatus, toStatus, changedBy };
    if (kind === 'repair') await tx.repairStatusHistory.create({ data: { ...data, repairTicketId: id } });
    else await tx.softwareStatusHistory.create({ data: { ...data, softwareRequestId: id } });
  }

  private async move(tx: Tx, kind: Kind, userId: string, row: Row, to: string, extra: object = {}) {
    if (!KINDS[kind].can(row.status, to)) throw new DomainError(KINDS[kind].state, 409, { status: row.status });
    await this.model(tx, kind).update({ where: { id: row.id }, data: { status: to, ...extra } });
    await this.history(tx, kind, row.id, row.status, to, userId);
  }

  create(userId: string, key: string, kind: Kind, input: NewRequest) {
    return this.idem.run({ actorKey: userId, scope: `shop.${kind}.request`, key, payload: input }, async (tx) => {
      const { customerId, user } = await customerOf(tx, userId);
      await lockRows(tx, 'customers', [customerId]);
      const open = await this.model(tx, kind).count({ where: { customerId, status: 'REQUESTED' } });
      if (open >= MAX_OPEN_REQUESTS) throw new DomainError('REQUEST_LIMIT', 409);
      const k = KINDS[kind];
      const { id: branchId } = await tx.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
      const year = Number(shopDateKey(new Date()).slice(0, 4));
      const [{ last }] = await tx.$queryRaw<{ last: number }[]>`
        INSERT INTO ${k.counter} AS c ("year","last") VALUES (${year}, 1)
        ON CONFLICT ("year") DO UPDATE SET "last" = c."last" + 1 RETURNING "last"`;
      const number = `${k.prefix}-${year}-${String(last).padStart(6, '0')}`;
      const data = { ...input, branchId, customerId, status: 'REQUESTED', createdBy: userId,
        customerNameSnapshot: user.fullName, contactPhoneSnapshot: user.phoneNormalized,
        ...(kind === 'repair' ? { ticketNumber: number } : { requestNumber: number }) };
      const row = await this.model(tx, kind).create({ data: data as unknown as Prisma.RepairTicketUncheckedCreateInput });
      await this.history(tx, kind, row.id, undefined, 'REQUESTED', userId);
      await this.audit.record(tx, { userId, action: `${kind}.request`, entityType: k.entity, entityId: row.id, after: input });
      return { id: row.id, number };
    });
  }

  private async owned(tx: Tx, userId: string, kind: Kind, id: string): Promise<Row> {
    const { customerId } = await customerOf(tx, userId);
    const row = await this.model(tx, kind).findFirst({ where: { id, customerId: { in: await customerGroupIds(tx, customerId) } } });
    if (!row) throw new DomainError('NOT_FOUND', 404);
    return row;
  }

  private change<T>(userId: string, action: string, key: string, kind: Kind, id: string, payload: unknown, work: (tx: Tx, row: Row) => Promise<T>) {
    return this.idem.run({ actorKey: userId, scope: `shop.${kind}.${action}:${id}`, key, payload }, async (tx) => {
      await lockRows(tx, KINDS[kind].table, [id]);
      const row = await this.owned(tx, userId, kind, id);
      const result = await work(tx, row);
      await this.audit.record(tx, { userId, action: `${kind}.customer-${action}`, entityType: KINDS[kind].entity, entityId: id, after: payload as object });
      return result;
    });
  }

  async mine(userId: string) {
    const { customerId } = await customerOf(this.prisma, userId);
    const where = { customerId: { in: await customerGroupIds(this.prisma, customerId) } };
    const rows = async (kind: Kind) => (await this.model(this.prisma, kind).findMany({ where, orderBy: { createdAt: 'desc' }, take: 50 }))
      .map((r) => ({ kind, id: r.id, number: this.number(kind, r), status: r.status, createdAt: r.createdAt,
        device: `${r.deviceBrand} ${r.deviceModel}` }));
    return [...await rows('repair'), ...await rows('software')].sort((a, b) => +b.createdAt - +a.createdAt);
  }

  /** Quotes and invoices only: diagnoses, parts and costs are internal. */
  async get(userId: string, kind: Kind, id: string) {
    const row = await this.owned(this.prisma, userId, kind, id);
    const owner = KINDS[kind].owner(id);
    const estimate = await this.quoting.latest(this.prisma, owner);
    const invoice = await this.quoting.activeInvoice(this.prisma, owner);
    const paid = invoice ? (await paidByInvoice(this.prisma, [invoice.id])).get(invoice.id) : undefined;
    return {
      id, kind, number: this.number(kind, row), status: row.status, createdAt: row.createdAt,
      device: `${row.deviceBrand} ${row.deviceModel}`, problemDescription: row.problemDescription,
      estimate: estimate && { id: estimate.id, version: estimate.version, status: estimate.status, currencyCode: estimate.currencyCode,
        totalAmount: estimate.totalAmount.toFixed(), validUntil: estimate.validUntil, closesAs: estimate.closesAs,
        expired: estimate.validUntil <= new Date(),
        items: estimate.items.map((i) => ({ description: i.description, quantity: i.quantity, unitPrice: i.unitPrice.toFixed(),
          discountAmount: i.discountAmount.toFixed() })) },
      invoice: invoice && { invoiceNumber: invoice.invoiceNumber, currencyCode: invoice.currencyCode,
        totalAmount: invoice.totalAmount.toFixed(), paidAmount: (paid ?? new Prisma.Decimal(0)).toFixed() },
    };
  }

  /** SRS 8.3, 14.8: the same approval and invoice as in the shop. */
  approve(userId: string, key: string, kind: Kind, id: string, input: { estimateId: string; channel: 'WEBSITE' | 'MOBILE_APP' }) {
    return this.change(userId, 'approve', key, kind, id, input, async (tx, row) => {
      if (row.status !== 'AWAITING_APPROVAL') throw new DomainError(KINDS[kind].state, 409, { status: row.status });
      const { closesAs, invoiceNumber } = await this.quoting.approve(tx, userId, KINDS[kind].owner(id), row.customerId,
        { estimateId: input.estimateId, approvalChannel: input.channel });
      await this.move(tx, kind, userId, row, closesAs ?? 'APPROVED');
      return { invoiceNumber };
    });
  }

  /** The shop may still be owed a fee, so staff close or re-quote; a refusal never does it (SRS 8.3). */
  decline(userId: string, key: string, kind: Kind, id: string, estimateId: string) {
    return this.change(userId, 'decline', key, kind, id, { estimateId }, async (tx) => {
      const estimate = await this.quoting.latest(tx, KINDS[kind].owner(id));
      if (!estimate || estimate.id !== estimateId || estimate.status !== 'PENDING') throw new DomainError('ESTIMATE_OUTDATED', 409);
      await tx.repairEstimate.update({ where: { id: estimateId }, data: { status: 'REJECTED' } });
      return { id };
    });
  }

  /** Only before the device reaches the shop. */
  cancel(userId: string, key: string, kind: Kind, id: string) {
    return this.change(userId, 'cancel', key, kind, id, {}, async (tx, row) => {
      if (row.status !== 'REQUESTED') throw new DomainError(KINDS[kind].state, 409, { status: row.status });
      await this.move(tx, kind, userId, row, 'CANCELLED', { closeReason: 'cancelled by the customer' });
      return { id };
    });
  }

  /** Staff: the device of an online request is now in the shop (SRS 8.1). */
  receive(userId: string, key: string, kind: Kind, id: string, input: { conditionOnIntake: string; accessoriesReceived: string }) {
    return this.idem.run({ actorKey: userId, scope: `${kind}.receive:${id}`, key, payload: input }, async (tx) => {
      await lockRows(tx, KINDS[kind].table, [id]);
      const row = await this.model(tx, kind).findUnique({ where: { id } });
      if (!row) throw new DomainError('NOT_FOUND', 404);
      if (row.status !== 'REQUESTED') throw new DomainError(KINDS[kind].state, 409, { status: row.status });
      await this.move(tx, kind, userId, row, 'RECEIVED', { ...input, receivedBy: userId, receivedAt: new Date() });
      await this.audit.record(tx, { userId, action: `${kind}.receive`, entityType: KINDS[kind].entity, entityId: id, after: input });
      return { id };
    });
  }
}
